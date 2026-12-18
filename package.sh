#!/bin/sh
set -eu

source_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
output_dir=${1:-.}
mkdir -p -- "$output_dir"
output_dir=$(CDPATH= cd -- "$output_dir" && pwd)
build_dir=$(mktemp -d)
trap 'rm -rf -- "$build_dir"' EXIT

cd "$source_dir"
glib-compile-resources --target="$build_dir/plyph.gresource" icons.gresource.xml
gnome-extensions pack --force --podir=po --out-dir="$output_dir" \
  --extra-source=actions.js \
  --extra-source=ai.js \
  --extra-source=models.js \
  --extra-source=providers.js \
  --extra-source=secrets.js \
  --extra-source=chatgpt.js \
  --extra-source=chatgptProtocol.js \
  --extra-source=diff.js \
  --extra-source=icons.js \
  --extra-source=i18n.js \
  --extra-source=markdown.js \
  --extra-source=shell \
  --extra-source=stylesheet.css \
  --extra-source="$build_dir/plyph.gresource" \
  --extra-source=icons/LICENSE-fluent.txt \
  --extra-source=icons/LICENSE-phosphor.txt \
  --extra-source=LICENSE \
  --schema=schemas/org.gnome.shell.extensions.ai-autocorrect.gschema.xml
