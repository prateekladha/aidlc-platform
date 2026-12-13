#!/usr/bin/env bash
# Create or update ONE secret in the deployment's OCI Vault. The value is read from stdin (or prompted for,
# hidden) — never passed on the command line, never echoed.
#
#   scripts/vault-put.sh GOOGLE_OAUTH_CLIENT_SECRET            # prompts (input hidden)
#   pbpaste | scripts/vault-put.sh GOOGLE_OAUTH_CLIENT_ID      # or pipe it in
#
# The vault is the one in deploy/helm/aidlc/values.yaml (override with VAULT_ID). Needs a configured `oci` CLI.
set -euo pipefail
NAME="${1:?usage: vault-put.sh SECRET_NAME   (value on stdin)}"
cd "$(dirname "$0")/.."
export SUPPRESS_LABEL_WARNING=True
VAULT_ID="${VAULT_ID:-$(awk '/vaultId:/{print $2}' deploy/helm/aidlc/values.yaml)}"

if [ -t 0 ]; then read -r -s -p "Value for $NAME (hidden): " VALUE; echo; else VALUE="$(cat)"; fi
[ -n "$VALUE" ] || { echo "empty value — nothing written" >&2; exit 1; }

COMP="$(oci kms management vault get --vault-id "$VAULT_ID" --query 'data."compartment-id"' --raw-output)"
MGMT="$(oci kms management vault get --vault-id "$VAULT_ID" --query 'data."management-endpoint"' --raw-output)"
KEY_ID="${KEY_ID:-$(oci kms management key list --all --compartment-id "$COMP" --endpoint "$MGMT" --query 'data[?"lifecycle-state"==`ENABLED`] | [0].id' --raw-output)}"
EXISTING="$(oci vault secret list --all --compartment-id "$COMP" --vault-id "$VAULT_ID" --name "$NAME" --query 'data[?"lifecycle-state"==`ACTIVE`] | [0].id' --raw-output 2>/dev/null || true)"

TMP="$(mktemp)"; chmod 600 "$TMP"; trap 'rm -f "$TMP"' EXIT
B64="$(printf '%s' "$VALUE" | base64 | tr -d '\n')"
if [ -n "$EXISTING" ] && [ "$EXISTING" != "null" ]; then
  printf '{"secretId":"%s","secretContentContent":"%s"}' "$EXISTING" "$B64" > "$TMP"
  oci vault secret update-base64 --from-json "file://$TMP" --query 'data."lifecycle-state"' --raw-output >/dev/null
  echo "updated  $NAME"
else
  printf '{"compartmentId":"%s","vaultId":"%s","keyId":"%s","secretName":"%s","secretContentContent":"%s"}' "$COMP" "$VAULT_ID" "$KEY_ID" "$NAME" "$B64" > "$TMP"
  oci vault secret create-base64 --from-json "file://$TMP" --query 'data."lifecycle-state"' --raw-output >/dev/null
  echo "created  $NAME"
fi
