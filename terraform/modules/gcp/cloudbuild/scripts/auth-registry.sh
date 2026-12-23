#!/usr/bin/env bash
set -euo pipefail

umask 077
gcloud auth print-access-token > /workspace/.ar-token
