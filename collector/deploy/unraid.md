# Move a paired collector to Unraid

Build the collector image from the `collector` directory. Use a local appdata directory on an Unraid disk or pool. The container runs as UID and GID 1000. The script publishes no host ports.

1. Run `docker build -t seven-seats/catalog-collector:unraid .` on the server. You can also transfer a matching Linux image with `docker save` and `docker load`.
2. Create a private appdata directory. Create a `secrets` directory inside it. Put the existing collector API token in `secrets/collector-token`. Put the existing receiver token in `secrets/publish-token`. Write the paired HTTPS endpoint, including `/api/catalog`, to `secrets/publish-url`.
3. Disable automatic startup on the old collector. Stop it cleanly. Copy the entire closed catalog directory to `catalog` under appdata. Keep the migration receipt and backup files with the database.
4. Put the resolved source and metadata provider settings in `catalog/settings.json`. Use the same sections as the existing collector. Preserve the source addresses, tokens, enabled sources, and metadata keys.
5. Give UID 1000 access to the two directories and their files. Use mode 0700 for the directories and 0600 for the files.
6. Run `sh deploy/unraid-start.sh /absolute/path/to/appdata/seven-seats-collector`. Enable **Autostart** for **seven-seats-collector** in the Unraid Docker tab.
7. From inside the container, check `/v1/health` and `/v1/publishing` on loopback port 3100. Use the collector token as a bearer credential. Compare the acknowledged revision with the host's Seven Seats library after a device scan.

Keep one active publisher. To move back, stop the Unraid collector and copy its latest closed catalog back before you restart the previous publisher.

## Share the collector with LivePoster

Create a dedicated Docker bridge with `docker network create liveposter-catalog`. Set `COLLECTOR_NETWORK=liveposter-catalog` when you run the start script. Select the same network in the LivePoster container settings. Keep the existing poster port mapping and appdata mount.

Set `COLLECTOR_URL=http://seven-seats-collector:3100` on LivePoster. Mount the single `secrets/collector-token` file read-only at `/run/secrets/collector-token`. Set `COLLECTOR_TOKEN_FILE=/run/secrets/collector-token`. The Seven Seats publishing credential stays in the collector. Check LivePoster's `/api/health` for `collector.available` after startup.
