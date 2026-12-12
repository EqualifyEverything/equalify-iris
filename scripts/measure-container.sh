#!/usr/bin/env bash
# Memory and process behaviour of an Iris image that includes the PDF tagger, under a hard
# container memory limit. Prints a table; asserts nothing. Absolute numbers depend on the host,
# so record them with the architecture and kernel in the migration issue, equalify-iris#672. Needs Docker with cgroup v2.
#
#   IMAGE=iris-monorepo:check FIXTURES=packages/iris-pdf/test/fixtures scripts/measure-container.sh [scenario...]
#
# Scenarios: idle tag1 tag2 oom timeout (default: all). Memory is the container cgroup's
# `memory.peak`, which counts every process in it, Node children and Tesseract included.
# For a real figure run on the production architecture: emulated arm64 is functional only.
#
#   IMAGE      the image to measure (required)
#   FIXTURES   host directory holding scan-300dpi.pdf and scan-300dpi.pages.json (required)
#   TAGGER     tagger command inside the image   (default /opt/iris-pdf/bin/iris-pdf)
#   PDF_DIR    the tagger package inside the image (default /opt/iris-pdf)
#   PAGES      pages in the generated scan        (default 25, the tagger's limit)
#   LIMIT      memory limit for tag1 and tag2     (default 2g)
#   LOW_LIMIT  memory limit for oom and timeout   (default 220m)
#   INIT       1 runs the server containers with an init process (docker --init)
#   PLATFORM   passed to docker run --platform    (default: the host's)
set -euo pipefail

: "${IMAGE:?set IMAGE}"
: "${FIXTURES:?set FIXTURES}"
TAGGER=${TAGGER:-/opt/iris-pdf/bin/iris-pdf}
PDF_DIR=${PDF_DIR:-/opt/iris-pdf}
PAGES=${PAGES:-25}
LIMIT=${LIMIT:-2g}
LOW_LIMIT=${LOW_LIMIT:-220m}
FIXTURES=$(cd "$FIXTURES" && pwd)
init=()
[ "${INIT:-}" = 1 ] && init=(--init)
platform=()
[ -n "${PLATFORM:-}" ] && platform=(--platform "$PLATFORM")

work=$(mktemp -d)
names=()
cleanup() {
  for n in "${names[@]}"; do docker rm -f "$n" >/dev/null 2>&1 || true; done
  rm -rf "$work"
}
trap cleanup EXIT
chmod 777 "$work" # the image's user is uid 1000, not this one

rows=()
row() { rows+=("| $1 | $2 | $3 | $4 |"); }
mb() { awk -v b="$1" 'BEGIN { printf "%.0f", b / 1048576 }'; }

# n pages of the scan fixture, made with the image's own mupdf.
docker run --rm "${platform[@]}" -v "$work:/work" -v "$FIXTURES:/fixtures:ro" -e PAGES="$PAGES" -e PDF_DIR="$PDF_DIR" \
  --entrypoint node "$IMAGE" -e '
    const fs = require("fs");
    import(process.env.PDF_DIR + "/node_modules/mupdf/dist/mupdf.js").then((mupdf) => {
      const n = +process.env.PAGES;
      const src = new mupdf.PDFDocument(fs.readFileSync("/fixtures/scan-300dpi.pdf"));
      const doc = new mupdf.PDFDocument();
      for (let i = 0; i < n; i++) doc.graftPage(-1, src, 0);
      fs.writeFileSync("/work/scan.pdf", doc.saveToBuffer("compress").asUint8Array());
      const p = JSON.parse(fs.readFileSync("/fixtures/scan-300dpi.pages.json", "utf8"));
      p.pages = Array.from({ length: n }, (_, i) => ({ sourcePage: i + 1, html: p.pages[0].html }));
      fs.writeFileSync("/work/pages.json", JSON.stringify(p));
    });' >/dev/null

arch=$(docker run --rm "${platform[@]}" --entrypoint uname "$IMAGE" -m)
echo "image $IMAGE, $arch, kernel $(docker run --rm --entrypoint uname "$IMAGE" -r), $PAGES pages" >&2

tag_cmd="$TAGGER tag --pdf /work/scan.pdf --pages /work/pages.json --out /work/out-\$\$.pdf --report /work/report-\$\$.json"

# A container running the server, for the scenarios that need Iris alive beside the tagger.
server() { # name limit
  names+=("$1")
  docker run -d --name "$1" "${platform[@]}" "${init[@]}" --memory="$2" --memory-swap="$2" -v "$work:/work" \
    -e OPENROUTER_API_KEY=unused -e IRIS_API_TOKEN=measure \
    "$IMAGE" >/dev/null
  for _ in $(seq 60); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$1")" = healthy ] && return 0
    [ "$(docker inspect -f '{{.State.Running}}' "$1")" = true ] || return 1
    sleep 1
  done
  return 1
}
healthy() { [ "$(docker inspect -f '{{.State.Running}} {{.State.Health.Status}}' "$1")" = "true healthy" ]; }
cgroup() { docker exec "$1" cat "/sys/fs/cgroup/$2"; }

scenarios=("$@")
[ ${#scenarios[@]} -gt 0 ] || scenarios=(idle tag1 tag2 oom timeout)

for s in "${scenarios[@]}"; do
  case "$s" in
    idle)
      if server m-idle "$LIMIT"; then
        sleep 5
        row idle "started, healthy" "$(mb "$(cgroup m-idle memory.peak)") peak, $(mb "$(cgroup m-idle memory.current)") now" "limit $LIMIT"
      else
        row idle "did not become healthy" "-" "$(docker logs m-idle 2>&1 | tail -1)"
      fi
      ;;
    tag1 | tag2)
      n=1; [ "$s" = tag2 ] && n=2
      out=$(docker run --rm "${platform[@]}" --memory="$LIMIT" --memory-swap="$LIMIT" -v "$work:/work" --entrypoint sh "$IMAGE" -c \
        "for i in \$(seq $n); do ($tag_cmd; echo exit=\$? >&2) & done; wait; echo PEAK=\$(cat /sys/fs/cgroup/memory.peak)" 2>&1) || true
      peak=$(sed -n 's/^PEAK=//p' <<<"$out")
      codes=$(grep -o 'exit=[0-9]*' <<<"$out" | tr '\n' ' ')
      row "$s" "${codes:-no exit reported}" "$([ -n "$peak" ] && mb "$peak" || echo '?') peak" "$n tagger(s), $PAGES pages, limit $LIMIT"
      ;;
    oom)
      # Which process the kernel kills when the tagger passes the limit: the tagger (Iris
      # keeps answering) or Iris itself. `tagger exit 137` alone does not say which.
      if server m-oom "$LOW_LIMIT"; then
        code=0; docker exec m-oom sh -c "$tag_cmd" >/dev/null 2>&1 || code=$?
        sleep 3
        state=$(docker inspect -f 'oom_killed={{.State.OOMKilled}} restarts={{.RestartCount}} running={{.State.Running}}' m-oom)
        up=down; healthy m-oom && up=healthy
        row oom "tagger exit $code, iris $up" "-" "$state, limit $LOW_LIMIT"
      else
        row oom "server did not start" "-" "limit $LOW_LIMIT"
      fi
      ;;
    timeout)
      # What a timed-out tag leaves behind. Iris's own timeout is a SIGTERM to the tagger;
      # `timeout` does the same here. Counts Tesseract processes (zombies included) afterwards.
      if server m-timeout "$LIMIT"; then
        killed=0
        for _ in 1 2 3; do
          code=0; docker exec m-timeout sh -c "timeout -s TERM 3 $tag_cmd" >/dev/null 2>&1 || code=$?
          [ "$code" = 124 ] && killed=$((killed + 1))
        done
        sleep 1
        # The image has no ps. Field 2 of /proc/PID/stat is the command, field 3 the state.
        read -r left zombies < <(docker exec m-timeout sh -c "cat /proc/[0-9]*/stat 2>/dev/null | awk '\$2 == \"(tesseract)\" && \$3 != \"Z\" { t++ } \$3 == \"Z\" { z++ } END { print t + 0, z + 0 }'")
        row timeout "$left tesseract running, $zombies zombies" "$(mb "$(cgroup m-timeout memory.current)") now" "$killed of 3 tags timed out, limit $LIMIT"
      else
        row timeout "server did not start" "-" "limit $LIMIT"
      fi
      ;;
    *) echo "unknown scenario: $s" >&2; exit 2 ;;
  esac
done

printf '| scenario | result | memory (MB) | notes |\n| --- | --- | --- | --- |\n'
printf '%s\n' "${rows[@]}"
