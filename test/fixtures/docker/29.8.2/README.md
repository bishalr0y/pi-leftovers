# docker 29.8.2 inventory capture

Client version 29.8.2. The local daemon was not running during capture, so
these files follow Docker's documented `--format '{{json .}}'` object shape
for `docker image ls --no-trunc --digests` and `docker ps -a --no-trunc`,
filled with synthetic image `fx-a:1.0.0` / `fx-b:2.0.0`. No image was
pulled, run, or deleted. Creation timestamps are present in the listing
because Docker emits them; the adapter must not treat them as pull time.

- `images.jsonl` — `docker image ls --no-trunc --digests --format '{{json .}}'`
- `ps-empty.jsonl` — `docker ps -a --no-trunc --format '{{json .}}'` with no
  containers
- `ps-in-use.jsonl` — the same listing when a container uses `fx-a`

To reproduce the format (read-only, requires a local unix socket):

```sh
env -i PATH="$(dirname "$(command -v docker)")" HOME="$(mktemp -d)" \
  DOCKER_HOST=unix:///var/run/docker.sock LANG=C \
  docker image ls --no-trunc --digests --format '{{json .}}'
```
