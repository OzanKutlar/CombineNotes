#!/bin/bash
# Opens CombineNotes in completely offline desktop mode.
# Make it executable once with: chmod +x scripts/combine-notes.command
set -euo pipefail

cd "$(dirname "$0")/.."

if [ ! -x ".venv/bin/python" ]; then
    echo "No virtual environment at $(pwd)/.venv."
    echo "Create it with: python3 -m venv .venv && .venv/bin/pip install -r requirements.txt"
    exit 1
fi

exec ".venv/bin/python" main.py "$@"
