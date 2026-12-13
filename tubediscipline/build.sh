#!/bin/sh
# Builds the extension. Needs Node.js (https://nodejs.org).
cd "$(dirname "$0")" && node build.js "$@"
