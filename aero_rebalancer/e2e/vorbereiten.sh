#!/usr/bin/env bash
# Prepares the local end-to-end test: fetches the Aero CL contracts (metadex-slipstream-public, the version
# deployed on 21 Oct 2026), adds the test mocks and compiles everything with Foundry.
# Needs: git, npm, Foundry (forge, anvil). Optional: SOLC=/path/to/solc-0.7.6 for an offline compiler.
set -euo pipefail
cd "$(dirname "$0")"

COMMIT=f99f2095918cab69eafeffa2c3d0a8762de737b7
REPO=https://github.com/dromos-labs/metadex-slipstream-public.git

if [ ! -d metadex-slipstream-public/.git ]; then
  git init -q metadex-slipstream-public
  git -C metadex-slipstream-public fetch -q --depth 1 "$REPO" "$COMMIT"
  git -C metadex-slipstream-public checkout -q FETCH_HEAD
fi

# Solidity libraries the contracts import (installed outside the repo, its own package.json pulls in much more)
if [ ! -d .soldeps/node_modules ]; then
  npm install --prefix .soldeps --no-save --no-package-lock --ignore-scripts \
    @openzeppelin/contracts@3.4.2-solc-0.7 @uniswap/lib@4.0.1-alpha base64-sol@1.1.0 \
    @nomad-xyz/excessively-safe-call@0.0.1-rc.1
fi
ln -sfn ../.soldeps/node_modules metadex-slipstream-public/node_modules

mkdir -p metadex-slipstream-public/contracts/e2e
cp Mocks.sol metadex-slipstream-public/contracts/e2e/Mocks.sol

cd metadex-slipstream-public
forge build --skip test --skip script ${SOLC:+--offline --use "$SOLC"}
echo "Fertig. Test starten mit: npm run e2e"
