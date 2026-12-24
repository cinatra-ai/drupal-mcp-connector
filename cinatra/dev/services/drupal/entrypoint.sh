#!/usr/bin/env bash
set -euo pipefail

# Entrypoint of the development Drupal. It starts a background task and then
# hands over to Apache. The background task waits for the database, installs
# Drupal into an empty database, enables the contributed modules and the Cinatra
# module, adds the demo content, and writes READY_FILE, which the health check in
# ../compose.yml looks for. A failure of a required step ends the task or keeps
# READY_FILE away, so the container never gets healthy; the log names the step.
# Only the clone of the Cinatra module may be absent, and only the export of the
# configuration may fail.
#
# No password and no key goes to the log. The task creates no key for the MCP
# endpoint: the connector's development hook makes its own.
#
# The Drupal code and the contributed modules are in the image (Dockerfile). The
# container must have this file as cinatra-drupal-entrypoint.sh: the connector's
# development hook finds a running bootstrap by that name.
#
# The default passwords are development values. Never use them for production.

DRUPAL_ADMIN_USER="${DRUPAL_ADMIN_USER:-admin}"
DRUPAL_ADMIN_PASS="${DRUPAL_ADMIN_PASS:-cinatra}"
# Letters and digits only: it becomes part of the database address.
DRUPAL_DB_PASSWORD="${DRUPAL_DB_PASSWORD:-drupal}"
DRUPAL_SITE_URL="${DRUPAL_SITE_URL:-http://localhost:8082}"

# Drupal code lives at /drupal (recommended-project, baked into the image).
DRUPAL_PATH=/drupal
WEB_ROOT="$DRUPAL_PATH/web"
SITES_DIR="$WEB_ROOT/sites/default"
# Outside the volume, so it belongs to this container only.
READY_FILE=/tmp/cinatra-drupal-ready

log() { printf "[cinatra-drupal] %s\n" "$*"; }

write_php_opcache_ini() {
  cat > /usr/local/etc/php/conf.d/cinatra-dev.ini <<'EOF'
opcache.revalidate_freq=0
opcache.validate_timestamps=1
EOF
}

wait_for_db() {
  log "Waiting for drupal-db..."
  for i in $(seq 1 60); do
    if mysql -h drupal-db -u drupal -p"$DRUPAL_DB_PASSWORD" -e "SELECT 1" drupal >/dev/null 2>&1; then
      log "drupal-db ready"
      return 0
    fi
    sleep 1
  done
  log "drupal-db never came up"
  return 1
}

install_drupal_if_needed() {
  local tables=""
  cd "$DRUPAL_PATH"
  # site:install drops every table, so only an empty database may get it. Any
  # other state that is not a finished installation (a module that breaks Drupal,
  # a lost settings volume, an interrupted installation) needs a person.
  tables="$(mysql -h drupal-db -u drupal -p"$DRUPAL_DB_PASSWORD" -N -B \
    -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'drupal'" 2>/dev/null)" || tables=""
  if [ "$tables" = "0" ]; then
    log "The database is empty — installing Drupal..."
    drush --root="$WEB_ROOT" site:install standard \
      --db-url="mysql://drupal:${DRUPAL_DB_PASSWORD}@drupal-db/drupal" \
      --account-name="$DRUPAL_ADMIN_USER" \
      --account-pass="$DRUPAL_ADMIN_PASS" \
      --site-name="Cinatra Dev Drupal" -y
  elif [ -z "$tables" ]; then
    log "ERROR: the tables of the database could not be counted — nothing was changed"
    return 1
  elif [ "$(drush --root="$WEB_ROOT" state:get install_task 2>/dev/null)" = "done" ]; then
    log "Drupal already installed"
  else
    log "ERROR: the database has $tables tables, but Drupal does not start from it or its installation never finished — nothing was changed"
    log "Look at 'drush --root=$WEB_ROOT status' in this container. Repair the cause and restart, or delete the data with 'docker compose down -v' for a new site"
    return 1
  fi
}

write_settings_local() {
  if [ ! -f "$SITES_DIR/settings.local.php" ]; then
    cat > "$SITES_DIR/settings.local.php" <<'EOF'
<?php
$settings['cache']['default'] = 'cache.backend.null';
$settings['cache']['bins']['render'] = 'cache.backend.null';
$settings['cache']['bins']['dynamic_page_cache'] = 'cache.backend.null';
$settings['cache']['bins']['page'] = 'cache.backend.null';
$config['system.performance']['css']['preprocess'] = FALSE;
$config['system.performance']['js']['preprocess'] = FALSE;
// The config sync directory is bind-mounted (cinatra/dev/services/compose.yml).
$settings['config_sync_directory'] = '/drupal/config/sync';
EOF
  fi
  if ! grep -q "settings.local.php" "$SITES_DIR/settings.php"; then
    cat >> "$SITES_DIR/settings.php" <<'EOF'

if (file_exists($app_root . '/' . $site_path . '/settings.local.php')) {
  include $app_root . '/' . $site_path . '/settings.local.php';
}
EOF
  fi
  if [ ! -f "$WEB_ROOT/sites/development.services.yml" ]; then
    cat > "$WEB_ROOT/sites/development.services.yml" <<'EOF'
parameters:
  twig.config:
    debug: true
    cache: false
EOF
  fi
}

ensure_content_types() {
  # Drupal 11.4's Standard install profile no longer ships the article/page
  # node types, but seed-content.php adds article/page nodes — and rendering a
  # node whose bundle is missing 500s in core's node preprocess. Create the
  # types (with the standard body field) when absent. Idempotent: existing types
  # (including ones from an older volume or a config:import) are left untouched.
  log "Ensuring article/page content types exist..."
  drush --root="$WEB_ROOT" php:eval '
    // Drupal 11.4 Standard also no longer ships the node `body` FIELD STORAGE
    // (it came with the removed default types) — node_add_body_field() dies
    // with "Attempt to create a field without a field_name" without it.
    if (\Drupal\field\Entity\FieldStorageConfig::loadByName("node", "body") === NULL) {
      \Drupal\field\Entity\FieldStorageConfig::create([
        "field_name" => "body",
        "entity_type" => "node",
        "type" => "text_with_summary",
      ])->save();
      fwrite(STDERR, "[cinatra-drupal] created missing node body field storage\n");
    }
    foreach (["article" => "Article", "page" => "Basic page"] as $type => $name) {
      $node_type = \Drupal\node\Entity\NodeType::load($type);
      if ($node_type === NULL) {
        $node_type = \Drupal\node\Entity\NodeType::create(["type" => $type, "name" => $name]);
        $node_type->save();
        fwrite(STDERR, "[cinatra-drupal] created missing content type: {$type}\n");
      }
      // Idempotent in core (returns the existing field when present), and
      // called unconditionally so a partially-created type self-heals its
      // missing body field on the next boot.
      node_add_body_field($node_type);
    }
  '
}

install_german() {
  if ! drush --root="$WEB_ROOT" pm:list --status=enabled --field=name 2>/dev/null | grep -qx "language"; then
    log "Installing language + locale modules..."
    drush --root="$WEB_ROOT" en language locale -y
  else
    log "language module already enabled"
  fi
  # Looked up on its own, so a start that ended between the two steps is completed.
  if [ "$(drush --root="$WEB_ROOT" config:get language.entity.de id --format=string 2>/dev/null)" != "de" ]; then
    log "Adding the German language..."
    drush --root="$WEB_ROOT" language:add de
  fi
}

install_paragraphs() {
  cd "$DRUPAL_PATH"
  # Check file presence AND DB state — module files can be absent even if the DB thinks
  # the module is enabled (happens when the container layer is reset after recreation).
  if [ ! -f "$WEB_ROOT/modules/contrib/paragraphs/paragraphs.module" ] || \
     ! drush --root="$WEB_ROOT" pm:list --status=enabled --field=name 2>/dev/null | grep -qx "paragraphs"; then
    log "Installing drupal/paragraphs (files or DB state missing)..."
    composer require drupal/paragraphs --no-interaction
    drush --root="$WEB_ROOT" en paragraphs entity_reference_revisions -y
  else
    log "paragraphs already enabled and files present"
  fi
}

apply_mcp_tools_patches() {
  # drupal/mcp_tools ^1.0 has a PHP 8 bug in AuditLogger::sanitizeDetails where
  # strtolower() is called on integer array keys (from array_keys($updates)).
  # This makes mcp_update_content return success:false even when the node save succeeded.
  # Patch applies (string) cast. Filed upstream.
  # TODO: upstream issue filed at https://www.drupal.org/project/mcp_tools (check for fix in next release)
  AUDIT_FILE="$WEB_ROOT/modules/contrib/mcp_tools/src/Service/AuditLogger.php"
  if [ -f "$AUDIT_FILE" ] && grep -q 'strtolower($key)' "$AUDIT_FILE"; then
    log "Applying mcp_tools AuditLogger PHP 8 strtolower patch..."
    sed -i 's/\$lowerKey = strtolower(\$key);/\$lowerKey = strtolower((string) \$key); \/\/ PHP 8 fix: array keys can be int/' "$AUDIT_FILE"
    drush --root="$WEB_ROOT" cr
    log "AuditLogger patch applied"
  fi
  # drupal/mcp_tools ^1.0 ContentAnalysisService::getRecentContent() calls date() with
  # $node->getCreatedTime() / $node->getChangedTime() which may return string on PHP 8.3
  # — date() requires ?int, so passes TypeError. Used by mcp_tools_get_recent_content
  # (drupal_node_get / drupal_node_list). Patch applies (int) cast.
  # TODO: upstream issue at https://www.drupal.org/project/mcp_tools
  CONTENT_FILE="$WEB_ROOT/modules/contrib/mcp_tools/src/Service/ContentAnalysisService.php"
  if [ -f "$CONTENT_FILE" ] && grep -q "date('Y-m-d H:i:s', \$node->getCreatedTime())" "$CONTENT_FILE"; then
    log "Applying mcp_tools ContentAnalysisService PHP 8 date() int cast patch..."
    sed -i "s/date('Y-m-d H:i:s', \\\$node->getCreatedTime())/date('Y-m-d H:i:s', (int) \\\$node->getCreatedTime())/g" "$CONTENT_FILE"
    sed -i "s/date('Y-m-d H:i:s', \\\$node->getChangedTime())/date('Y-m-d H:i:s', (int) \\\$node->getChangedTime())/g" "$CONTENT_FILE"
    drush --root="$WEB_ROOT" cr
    log "ContentAnalysisService date() patch applied"
  fi
}

# -----------------------------------------------------------------------------
# Module-enable helpers.
#
# `drupal/mcp_tools` pulls `drupal/tool` and core's `update` module in as
# dependencies, so `drush en mcp_tools ...` installs `update` too. When
# `update.settings` is ALREADY present in active configuration while the
# `update` module itself is not enabled, Drupal's ConfigInstaller refuses the
# install with a PreExistingConfigException — and under `set -e` that aborted
# the whole background bootstrap before activate_widget_module() ever ran.
#
# The rules below keep `set -e` untouched and make that state deterministic:
# the conflicting configuration objects are deleted in a defined order and the
# enable is retried exactly once, and every drush failure is echoed through
# this script's own log stream so the container log carries the real cause.
# -----------------------------------------------------------------------------

module_is_enabled() {
  drush --root="$WEB_ROOT" pm:list --status=enabled --field=name 2>/dev/null | grep -qx "$1"
}

# Read the config object names out of a PreExistingConfigException message:
#   Configuration objects (update.settings, foo.bar) provided by update
#   already exist in active configuration
# The message wraps across lines, so flatten it first. Prints one name per
# line, sorted (a defined, deterministic order); prints nothing when the
# message is not that exception.
preexisting_config_objects() {
  printf '%s\n' "$1" \
    | tr '\n' ' ' \
    | grep -o 'Configuration objects ([^)]*)' \
    | sed -e 's/^Configuration objects (//' -e 's/)$//' \
    | tr ',' '\n' \
    | tr -d ' ' \
    | grep -E '^[A-Za-z0-9_.]+$' \
    | sort -u \
    || true
}

# Enable modules, tolerating exactly the pre-existing-configuration class.
# On any failure the drush output is re-printed on THIS script's stdout next to
# a marked ERROR line, so the container log shows why a bootstrap ended.
drush_en() {
  local out="" status=0 objects="" obj=""
  log "Enabling module(s): $*"
  out="$(drush --root="$WEB_ROOT" en "$@" -y 2>&1)" && status=0 || status=$?
  if [ -n "$out" ]; then
    printf '%s\n' "$out"
  fi
  if [ "$status" -eq 0 ]; then
    return 0
  fi
  log "ERROR: drush en $* failed (exit $status)"
  objects="$(preexisting_config_objects "$out")"
  if [ -z "$objects" ]; then
    return "$status"
  fi
  log "Pre-existing configuration blocked the install; deleting the stray object(s) and retrying once"
  for obj in $objects; do
    log "Deleting stray configuration object (its module is not enabled): $obj"
    out="$(drush --root="$WEB_ROOT" config:delete "$obj" -y 2>&1)" && status=0 || status=$?
    if [ -n "$out" ]; then
      printf '%s\n' "$out"
    fi
    if [ "$status" -ne 0 ]; then
      log "ERROR: could not delete stray configuration object $obj (exit $status)"
      return "$status"
    fi
  done
  out="$(drush --root="$WEB_ROOT" en "$@" -y 2>&1)" && status=0 || status=$?
  if [ -n "$out" ]; then
    printf '%s\n' "$out"
  fi
  if [ "$status" -ne 0 ]; then
    log "ERROR: drush en $* still failed after reconciling pre-existing configuration (exit $status)"
    return "$status"
  fi
  log "Enabled after reconciling pre-existing configuration: $*"
  return 0
}

# Enable core's `update` module on its own, ahead of anything that depends on
# it. Idempotent: on a site where the install profile already enabled `update`
# (the common case, and the one a successful bring-up shows) this does nothing
# at all. Running it FIRST is what makes the dependent install deterministic:
# the conflicting state is reconciled here, by a call whose only job is that
# module, instead of surfacing halfway through a five-module install.
ensure_update_module() {
  if module_is_enabled update; then
    log "update module already enabled — nothing to reconcile"
    return 0
  fi
  log "Enabling the update module first (mcp_tools depends on it transitively)..."
  drush_en update
}

install_mcp_tools() {
  cd "$DRUPAL_PATH"
  # Check file presence AND DB state — module files can be absent even if the DB thinks
  # the module is enabled (happens when the container layer is reset after recreation).
  # The remote endpoint is switched on last, so a bootstrap that ended halfway
  # through this function runs it again.
  if [ ! -f "$WEB_ROOT/modules/contrib/mcp_tools/mcp_tools.module" ] || \
     ! module_is_enabled mcp_tools || ! module_is_enabled mcp_tools_content || \
     ! drush --root="$WEB_ROOT" config:get mcp_tools_remote.settings enabled --format=string 2>/dev/null | grep -qxE "1|true"; then
    log "Installing drupal/mcp_tools (files or DB state missing)..."
    composer config minimum-stability dev --no-interaction
    composer config prefer-stable true --no-interaction
    # The same exact versions as in the Dockerfile (the reasons are there).
    composer require drupal/tool:1.0.0-beta12 drupal/mcp_tools:1.0.0-beta19 --no-interaction
    # `update` is enabled explicitly and idempotently BEFORE the
    # dependent install, so a pre-existing update.settings can no longer abort
    # the bootstrap from inside the mcp_tools enable.
    ensure_update_module
    # mcp_tools is enabled in its own drush call, before its submodules. In
    # 1.0.0-beta19, mcp_tools_remote_requirements() calls
    # Drupal\mcp_tools\Mcp\Sdk, a class of mcp_tools. `drush en` checks the
    # install requirements of all modules of the call before it installs any
    # of them, and the classes of a module that is not installed cannot be
    # loaded yet. One call for the three modules therefore fails with
    # 'Class "Drupal\mcp_tools\Mcp\Sdk" not found'.
    drush_en mcp_tools
    drush_en mcp_tools_remote mcp_tools_content
    # TODO: upstream issue — drupal/mcp_tools ships with remote endpoint disabled
    # (enabled=false, uid=0) by default. No setup wizard exists; these three config:set
    # calls are required to activate the MCP HTTP endpoint. Filed/tracked at:
    # https://www.drupal.org/project/mcp_tools (file issue if not yet present).
    drush --root="$WEB_ROOT" config:set mcp_tools_remote.settings uid 1 -y
    drush --root="$WEB_ROOT" config:set mcp_tools_remote.settings allow_uid1 true -y
    drush --root="$WEB_ROOT" config:set mcp_tools_remote.settings enabled true -y
  else
    log "mcp_tools already enabled"
  fi
}

# Set to 1 by activate_widget_module only when the cinatra module is confirmed
# enabled this boot. bootstrap() gates export_config on it so a boot that could
# NOT enable the widget never persists a cinatra-less config to config/sync.
WIDGET_ENABLED=0
# Set to 1 when the folder of the Cinatra module is not empty but the module
# cannot be enabled, or when the cache rebuild after it fails.
WIDGET_FAILED=0

activate_widget_module() {
  # The folder first: a site that has the module enabled keeps saying so when its
  # clone is broken.
  if [ -z "$(ls -A "$WEB_ROOT/modules/custom/cinatra")" ]; then
    log "No clone of the Cinatra module: $WEB_ROOT/modules/custom/cinatra is empty — the site runs without it"
  elif [ ! -f "$WEB_ROOT/modules/custom/cinatra/cinatra.module" ]; then
    WIDGET_FAILED=1
    log "ERROR: $WEB_ROOT/modules/custom/cinatra is not empty but has no cinatra.module — it is no usable clone of the Cinatra module; the site will not be ready"
  elif module_is_enabled cinatra; then
    WIDGET_ENABLED=1
  else
    # A freshly mounted module is not yet in Drupal's cached extension list, and
    # `drush en cinatra` then fails with "missing modules cinatra". A cache
    # rebuild rescans modules/custom, so the module is found.
    log "Rebuilding cache so the bind-mounted cinatra module is discovered..."
    drush --root="$WEB_ROOT" cr || true
    log "Enabling cinatra module..."
    # A failure here does not stop the demo content, which does not need the
    # module, but the site does not count as ready.
    if drush --root="$WEB_ROOT" en cinatra -y; then
      WIDGET_ENABLED=1
    else
      WIDGET_FAILED=1
      log "ERROR: enabling the cinatra module failed — continuing with the demo content; the site will not be ready"
    fi
  fi
  # NOTE: cinatra_url is intentionally NOT set here. It is the BROWSER-reachable
  # widget origin (e.g. http://localhost:3000), which a container-side
  # CINATRA_BASE_URL (http://host.docker.internal:3000) would get wrong. The
  # connector's development hook (src/dev-setup.ts) owns cinatra_url + api_key
  # + instance_id and pushes the browser-safe values on each start of Cinatra.
  if ! drush --root="$WEB_ROOT" cr; then
    WIDGET_FAILED=1
    log "ERROR: the cache rebuild failed — the site will not be ready"
  fi
}

CONFIG_SYNC_DIR="/drupal/config/sync"

export_config() {
  # The folder is a copy to read or to compare. It is never imported here: an
  # import puts back the last export and so undoes every setting somebody changed
  # since, and a new site refuses the export of another one.
  # Without the Cinatra module the last export stays, because it is the complete
  # one.
  if [ "$WIDGET_ENABLED" != "1" ]; then
    log "Skipping config export — cinatra widget module not enabled this boot (would persist an incomplete config)"
    return 0
  fi
  log "Exporting config to $CONFIG_SYNC_DIR..."
  drush --root="$WEB_ROOT" config:export --destination="$CONFIG_SYNC_DIR" -y || \
    log "WARNING: config:export failed — check permissions on $CONFIG_SYNC_DIR"
}

SEED_CONTENT_SCRIPT="/opt/cinatra-dev-content/seed-content.php"
SEED_CONTENT_JSON="/opt/cinatra-dev-content/seed-content.json"

seed_content() {
  # Seed generic, fictional demo nodes (idempotent). The script + manifest are
  # bind-mounted by cinatra/dev/services/compose.yml.
  log "Seeding generic dev content via drush php:script..."
  CINATRA_DEV_CONTENT_JSON="$SEED_CONTENT_JSON" \
    drush --root="$WEB_ROOT" php:script "$SEED_CONTENT_SCRIPT"
}

bootstrap() {
  wait_for_db || return 0
  install_drupal_if_needed
  write_settings_local
  ensure_content_types
  install_paragraphs
  install_mcp_tools
  apply_mcp_tools_patches
  install_german
  activate_widget_module
  export_config
  seed_content
  if [ "$WIDGET_FAILED" = "1" ]; then
    log "ERROR: bootstrap incomplete — see the ERROR lines above"
    return 1
  fi
  touch "$READY_FILE"
  log "Bootstrap complete. Drupal at $DRUPAL_SITE_URL"
}

main() {
  rm -f "$READY_FILE"
  write_php_opcache_ini
  bootstrap &
  exec apache2-foreground
}

main "$@"
