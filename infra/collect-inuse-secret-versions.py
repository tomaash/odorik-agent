#!/usr/bin/env python3
"""Print `project<TAB>secret<TAB>version` for every Secret Manager version that a
deployed workload references, so pruning never destroys a live credential.

  infra/collect-inuse-secret-versions.py PROJECT [PROJECT ...]

Scanned, in every Cloud Run region the project offers (on-demand jobs and
services in a region nobody remembers are exactly what a fixed region list
misses):

  * Cloud Run services: the current template, plus every revision that is
    receiving traffic or carries a traffic tag (a rollout can leave traffic on
    a revision pinned to an older version);
  * Cloud Run jobs: the job template (env and secret volumes);
  * Cloud Functions (1st gen): secret env vars and volumes. 2nd-gen and
    Firebase functions are Cloud Run services and are covered above.

Firebase pins an exact version rather than `latest`, so the pinned number is
what has to be kept. `latest` references are printed too; the pruner always
keeps the newest enabled version anyway.

Fails closed: any listing error other than "API not enabled" exits non-zero
with nothing printed, so the pruner never acts on a partial picture.
Uses the Cloud Run Admin API v2 with the gcloud access token.
"""

import json
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request


class Incomplete(Exception):
    pass


def gcloud(args):
    result = subprocess.run(["gcloud", *args], capture_output=True, text=True)
    if result.returncode != 0:
        raise Incomplete(f"gcloud {' '.join(args)} failed: {result.stderr.strip()}")
    return result.stdout.strip()


TOKEN = None


def token():
    global TOKEN
    if TOKEN is None:
        TOKEN = gcloud(["auth", "print-access-token"])
    return TOKEN


def get(url, optional_api=False):
    """GET JSON. With optional_api, a disabled API or missing resource yields None."""
    request = urllib.request.Request(url, headers={"Authorization": f"Bearer {token()}"})
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return json.loads(response.read().decode())
    except urllib.error.HTTPError as error:
        body = error.read().decode(errors="replace")
        if optional_api and error.code in (403, 404) and (
            "SERVICE_DISABLED" in body or "has not been used" in body or error.code == 404
        ):
            return None
        # An org policy that forbids a region also forbids deploying anything there.
        if error.code == 403 and "LOCATION_POLICY_VIOLATED" in body:
            return None
        raise Incomplete(f"GET {url} -> HTTP {error.code}: {body[:300]}")
    except urllib.error.URLError as error:
        raise Incomplete(f"GET {url} failed: {error}")


def paged(url, key, optional_api=False):
    page_token = None
    while True:
        target = url if not page_token else f"{url}{'&' if '?' in url else '?'}pageToken={urllib.parse.quote(page_token)}"
        body = get(target, optional_api=optional_api)
        if body is None:
            return
        yield from body.get(key, [])
        page_token = body.get("nextPageToken")
        if not page_token:
            return


def run_regions(project):
    body = get(f"https://run.googleapis.com/v1/projects/{project}/locations", optional_api=True)
    if body is None:
        return []
    return sorted({location["locationId"] for location in body.get("locations", [])})


class Collector:
    def __init__(self, projects):
        self.pinned = set()
        # Secret references may name the project by number; map both forms.
        self.alias = {}
        for project in projects:
            number = gcloud(["projects", "describe", project, "--format=value(projectNumber)"])
            self.alias[project] = project
            self.alias[number] = project

    def add(self, default_project, secret_ref, version):
        version = str(version or "").strip()
        secret_ref = str(secret_ref or "").strip()
        if not secret_ref or not version:
            return
        project = default_project
        name = secret_ref
        parts = secret_ref.split("/")
        if len(parts) >= 4 and parts[0] == "projects" and parts[2] == "secrets":
            project = self.alias.get(parts[1], parts[1])
            name = parts[3]
            if len(parts) >= 6 and parts[4] == "versions":
                version = parts[5]
        self.pinned.add((project, name, version))

    def add_v2_template(self, project, template):
        for container in template.get("containers", []) or []:
            for env in container.get("env", []) or []:
                ref = (env.get("valueSource") or {}).get("secretKeyRef")
                if ref:
                    self.add(project, ref.get("secret"), ref.get("version"))
        for volume in template.get("volumes", []) or []:
            secret = volume.get("secret")
            if not secret:
                continue
            items = secret.get("items") or []
            if not items:
                self.add(project, secret.get("secret"), "latest")
            for item in items:
                self.add(project, secret.get("secret"), item.get("version") or "latest")

    def scan_project(self, project):
        regions = run_regions(project)
        base = "https://run.googleapis.com/v2"
        for region in regions:
            parent = f"projects/{project}/locations/{region}"
            for service in paged(f"{base}/{parent}/services?pageSize=500", "services"):
                self.add_v2_template(project, service.get("template", {}))
                revisions = {
                    status.get("revision")
                    for status in service.get("trafficStatuses", []) or []
                    if status.get("revision") and (status.get("percent") or status.get("tag"))
                }
                if service.get("latestReadyRevision"):
                    revisions.add(service["latestReadyRevision"].rsplit("/", 1)[-1])
                for revision in sorted(r for r in revisions if r):
                    name = revision if revision.startswith("projects/") else f"{service['name']}/revisions/{revision}"
                    body = get(f"{base}/{name}")
                    self.add_v2_template(project, body)
            for job in paged(f"{base}/{parent}/jobs?pageSize=500", "jobs"):
                self.add_v2_template(project, (job.get("template") or {}).get("template", {}))
        for function in paged(
            f"https://cloudfunctions.googleapis.com/v1/projects/{project}/locations/-/functions?pageSize=500",
            "functions",
            optional_api=True,
        ):
            for env in function.get("secretEnvironmentVariables", []) or []:
                secret_project = env.get("projectId") or project
                self.add(project, f"projects/{secret_project}/secrets/{env.get('secret')}", env.get("version") or "latest")
            for volume in function.get("secretVolumes", []) or []:
                secret_project = volume.get("projectId") or project
                versions = volume.get("versions") or [{"version": "latest"}]
                for item in versions:
                    self.add(project, f"projects/{secret_project}/secrets/{volume.get('secret')}", item.get("version") or "latest")
        print(f"scanned {project}: {len(regions)} Cloud Run regions", file=sys.stderr)


def main():
    projects = sys.argv[1:]
    if not projects:
        sys.exit("Usage: collect-inuse-secret-versions.py PROJECT [PROJECT ...]")
    try:
        collector = Collector(projects)
        for project in projects:
            collector.scan_project(project)
    except Incomplete as error:
        print(f"ERROR: incomplete scan, refusing to report: {error}", file=sys.stderr)
        sys.exit(1)
    for project, secret, version in sorted(collector.pinned):
        print(f"{project}\t{secret}\t{version}")


if __name__ == "__main__":
    main()
