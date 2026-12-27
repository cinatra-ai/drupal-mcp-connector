# Development services

`cinatra/dev/services/compose.yml` starts Drupal 11 with a MariaDB database, Drush, the modules `mcp_tools` 1.0.0-beta19, `tool` 1.0.0-beta12 and `paragraphs`, and some demo pages, for local work on this connector. It needs Docker and an image build on the first start. Every login in the file is a fixed development value, so never use it for production. Run the commands in the root folder of this repository.

1. Clone the Cinatra module into the folder the compose file mounts (git ignores it): `git clone https://github.com/cinatra-ai/drupal-module.git cinatra/dev/services/drupal-module`. A new site runs without it, but the widget and Cinatra's development setup do not; a site that has the module enabled does not start without it. Clone before the first start: Docker creates an empty folder in its place.
2. Start Drupal and wait until it is installed and filled: `docker compose -f cinatra/dev/services/compose.yml up -d --build --wait`. It answers on `http://localhost:8082`; sign in at `/user/login` as `admin` with the password `cinatra`. The MCP endpoint is `/_mcp_tools`.
3. Stop: `docker compose -f cinatra/dev/services/compose.yml down`. Add `-v` to delete the data too. Every start exports the site configuration to `cinatra/dev/services/drupal/config/`, to read or compare; the site never reads it back.

Set a variable in the shell or in `cinatra/dev/services/.env` (git ignores the file):

| Variable | Default | Meaning |
|---|---|---|
| `CINATRA_EXT_CINATRA_HAI_SDRUPAL_HMCP_HCONNECTOR__DEV_HTTP_PORT` | `8082` | Port of Drupal on this machine |
| `DRUPAL_DEV_DB_PORT` | `3308` | Port of MariaDB on this machine |
| `CINATRA_EXT_CINATRA_HAI_SDRUPAL_HMCP_HCONNECTOR__DEV_CONTAINER_PREFIX` | `cinatra-drupal` | Start of every container name |
| `DRUPAL_DEV_ADMIN_PASSWORD` | `cinatra` | Password of the Drupal user `admin`; set it before the first start |
| `DRUPAL_DEV_DB_PASSWORD` | `drupal` | Password of the database user `drupal`, letters and digits only; set it before the first start |
| `DRUPAL_DEV_DB_ROOT_PASSWORD` | `drupal-root` | Password of the database user `root`; set it before the first start |
| `DRUPAL_DEV_CINATRA_URL` | `http://host.docker.internal:3000` | Where the module sends its server-side calls; the module accepts only `localhost`, `127.0.0.1`, `[::1]` and `host.docker.internal` as the host |

A start installs Drupal only into an empty database. When Drupal cannot start from a database with content, the start changes nothing, the container does not get healthy, and `docker logs cinatra-drupal-1` names the cause. The log never shows a password or a key.

Cinatra's development setup creates its own key for the MCP endpoint. To get one by hand: `docker exec cinatra-drupal-1 drush --root=/drupal/web mcp-tools:remote-key-create --label=my-test --scopes=read,write`. Cinatra's development setup follows the container prefix and HTTP port in the table. Set the same variables for the application and Docker Compose.

The services are those of the `drupal` profile in the Cinatra repository. The differences: both ports are published on `127.0.0.1` only, the MariaDB image is bound to a digest, Drupal has a health check that passes only when every required step of the first start worked, the values in the table are variables, a start never reinstalls Drupal over a database with content, never imports the exported configuration and creates no MCP key, the demo content file holds only the Drupal part, no profile is needed, and the project has its own name and so its own data. The module `tool` is pinned to 1.0.0-beta12, which the Cinatra repository leaves open: with 1.0.0-rc1, `mcp_tools` 1.0.0-beta19 answers every MCP call with an error 500 (tested on 2026-12-23). The variable `MCP_TOOLS_API_KEY` is gone, because nothing reads it. The agent runtime, which that profile starts too, stays in the Cinatra repository. Both use the same container names and ports, so run only one at a time and remove the other with `down` first.
