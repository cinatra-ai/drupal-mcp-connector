# Drupal for the development services of this connector, with Drush and the
# contributed modules built in.
#
# The official `drupal` image brings PHP, Apache, the PHP extensions and the
# Drupal code. This file adds only what the development site needs on top.
#
# The digest decides what is pulled; it is the multi-arch index, so the same
# line builds on amd64 and arm64. At a change of the base image:
#   docker buildx imagetools inspect drupal:11-apache
FROM drupal:11-apache@sha256:19d937805c0ad5e5dde5750237633b5da5d367779ebb9b694b53a4e1cdf79ef5

# The official image has the project in /opt/drupal and links the web root to it.
# entrypoint.sh, the mounts in ../compose.yml and the connector's development
# hook use /drupal. Docker resolves a mount through this link.
RUN ln -s /opt/drupal /drupal

# git and unzip are for Composer; the database client is for the wait in
# entrypoint.sh.
RUN set -eux; \
    apt-get update; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        git unzip default-mysql-client; \
    rm -rf /var/lib/apt/lists/*

WORKDIR /opt/drupal

# Drush has to be in the project itself, next to drupal/core. The link makes a
# bare `drush` work where PATH was reset.
RUN set -eux; \
    composer require drush/drush:^13 --no-interaction 2>&1 | tail -3; \
    ln -sf /opt/drupal/vendor/bin/drush /usr/local/bin/drush

# The contributed modules. entrypoint.sh enables them and installs the same
# constraints when the files are missing. drupal/mcp_tools is pinned to exactly
# 1.0.0-beta19: 1.0.0-beta18 needs enshrined/svg-sanitize ^0.22, whose only
# release has security advisories, so Composer refuses it. drupal/tool is pinned
# to 1.0.0-beta12: with 1.0.0-rc1 that mcp_tools release answers every MCP call
# with an error 500. Move the two pins together.
RUN set -eux; \
    composer config minimum-stability dev --no-interaction; \
    composer config prefer-stable true --no-interaction; \
    composer require \
        drupal/paragraphs \
        "drupal/tool:1.0.0-beta12" \
        "drupal/mcp_tools:1.0.0-beta19" \
        --no-interaction 2>&1 | tail -5; \
    chown -R www-data:www-data web/sites web/modules web/themes

# Check the result through /drupal, so a broken link fails the build and not the
# first start.
RUN set -eux; \
    test -f /drupal/composer.json; \
    test -d /drupal/web/core; \
    test -d /drupal/web/modules/contrib/mcp_tools; \
    test -d /drupal/web/modules/contrib/paragraphs; \
    test -L /var/www/html; \
    drush --root=/drupal/web --version; \
    mysql --version; \
    echo "Drupal + Drush + contrib modules OK"

# Only sites/default (settings and uploaded files) has to persist. Spell it as
# the mount in ../compose.yml does, not as /opt/drupal/...: Docker compares the
# two as text, and another spelling adds a second, anonymous volume.
VOLUME ["/drupal/web/sites/default"]

# ../compose.yml puts entrypoint.sh in front; it ends in apache2-foreground.
CMD ["apache2-foreground"]
