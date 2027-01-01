# Build and verify a SyncSlot release

Use a fresh checkout of main, Node.js 24, Git with `git archive --add-virtual-file` support, and tar. Start from the repository root.

    git switch main
    git pull --ff-only
    npm run release:package -- ../syncslot-release HEAD

The command creates a directory named for the application version and Git revision. It contains a compressed runtime archive, a SHA-256 checksum file and release metadata with the full commit ID. The archive includes the server, browser assets, package manifests, NGINX configuration, runbooks and a generated `release-revision.json` stamped with the same commit ID. The command archives committed files and refuses to overwrite an existing bundle. Rebuilding the same revision with the same Git and Node.js toolchain produces the same bytes. [Git archive documentation](https://git-scm.com/docs/git-archive)

## Verify and start the archive

From a trusted SyncSlot checkout, use the full commit ID from the candidate’s GitHub Actions run.

    npm run release:verify -- /path/to/bundle "$revision"

The command checks the expected revision, the checksum file, the archive bytes, and the version and revision embedded in the archive. It also requires the runtime entry points under `syncslot/`, rejects paths outside that root, and rejects links or special files. Use bundles from the SyncSlot release workflow or a trusted checkout so the source of the metadata is known.

From the bundle directory on Linux, use the archive filename listed in the metadata.

    archive=$(node -p 'require("./release.json").archive')
    sha256sum -c "$archive.sha256"
    tar -xzf "$archive"
    cd syncslot
    npm start

Open http://127.0.0.1:3000 for the local demo. Runtime startup needs Node.js and writable storage. For a deployment with operator-managed rooms, follow the configuration and database procedures. [Deployment guide](deployment.md) · [Database recovery](database-recovery.md)

## Run release acceptance

From the Git checkout, install the browser dependencies and run the suites. The release archive test also needs NGINX, OpenSSL and tar.

    npm ci
    npx playwright install --with-deps --only-shell chromium
    npm test
    npm run test:browser
    npm run test:release

The release suite checks reproducible archive bytes, both recorded revisions, checksum, and overwrite protection. Both the verifier and installer must reject a mismatched embedded revision in an archive with a matching checksum and all required entry points. The suite unpacks the candidate and runs HTTPS staging and database cutover checks with the extracted application, tools and NGINX files. During maintenance it checks for mismatched worker revisions and production settings, and confirms both booking routes are closed. It verifies availability and private readiness routing after reopening.

The packaged recovery commands must reject a weakened booking index, an altered overlap trigger, overlapping published slots and a withdrawn slot with an active booking. Each rejected copy passes SQLite's own integrity check. Verify the following results in the staging job on the candidate revision.

- Before and after recovery, 30 concurrent requests for one slot yield one booking and 29 conflicts.
- After recovery, 12 overlapping publication requests with distinct start times in one room yield one new slot and 11 conflicts. The proxy log must show requests reaching both workers.

The suite packages a second Git revision and starts both workers on it. It then switches to the candidate and back while NGINX holds traffic in maintenance for each restart. The earlier release must retain a booking accepted by the candidate on the same database. The baseline defaults to the first parent of the tested commit. On a feature branch, set `SYNCSLOT_RELEASE_BASELINE=origin/main` to rehearse against the preceding release explicitly. The checkout must include that revision and the baseline must support worker revision reporting. [Release switch and rollback](deployment.md#switch-or-roll-back-a-release)

After a push to main, the **Verify SyncSlot** workflow waits for application, browser and archive acceptance checks to pass. It builds the candidate, verifies the packaged revision against the workflow commit, and uploads the bundle under **Artifacts**. Download it from the run for the revision you plan to deploy. GitHub retains these candidate artifacts for seven days. [GitHub Actions artifacts](https://docs.github.com/en/actions/tutorials/store-and-share-data)

Before the February release, record live inbox delivery, release-host rehearsal and manual screen-reader results alongside the CI evidence. [SDLC plan](sdlc.md)
