# shellcheck shell=bash
# Sourced by rein's scripts: every set H4RN_* variable whose REIN_* name is
# unset is exported under the rein name, with one warning naming it (never
# its value). rein was h4rn up to 1.3 (ADR-066).
rein_promote_legacy_env() {
  local legacy new
  while IFS= read -r legacy; do
    [[ -n "${legacy}" ]] || continue
    new="REIN_${legacy#H4RN_}"
    if [[ -z "${!new+set}" ]]; then
      export "${new}=${!legacy}"
      printf 'warning: %s is deprecated; set %s instead\n' "${legacy}" "${new}" >&2
    fi
  done < <(compgen -e | grep '^H4RN_.' || true)
}
rein_promote_legacy_env
