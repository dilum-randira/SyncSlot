# Rehearse the HTTPS deployment

Run the staging suite on Linux with Node.js 24 or later, NGINX and OpenSSL on your path. Set `NGINX_BIN` if NGINX is installed outside the path.

```sh
npm test
npm run test:staging
```

The staging suite binds to loopback, creates a temporary certificate and SQLite database, and starts two SyncSlot workers behind the repository’s NGINX configuration. It checks the HTTP redirect, HTTPS responses, secure cookies, health endpoints and account request limits. It also verifies an operator-published slot, sends 30 simultaneous booking requests through both workers, and checks that exactly one booking exists. The suite then checks receipt replay, cancellation, rebooking and password recovery. Verification and reset messages use a temporary file outbox. A separate recovery check gates HTTPS traffic during maintenance, starts both workers on the restored database, and repeats the booking race after reopening.

## Configure a direct HTTPS endpoint

1. Run both SyncSlot workers on the same host, bound to `127.0.0.1` at ports `3001` and `3002`. Give both processes the same absolute `SYNCSLOT_DB` path and set `SYNCSLOT_DEMO_DATA=0` and `SYNCSLOT_SECURE_COOKIES=1`. Adjust the NGINX upstream list if you run a single worker.
2. Copy `deploy/nginx/account-limits.conf` and `deploy/nginx/site-routes.conf` into `/etc/nginx/syncslot/`. Install `deploy/nginx/syncslot.conf.example` as a site included by NGINX’s `http` context. Replace the example hostname and set the certificate and key paths. The TLS certificate must match the staging hostname.
3. Set `SYNCSLOT_PUBLIC_URL` to the HTTPS origin and configure the authorized mail transport on both workers. [Account email setup](deployment.md#configure-account-email)
4. Run `nginx -t` before reloading the proxy, then check `/healthz` and `/readyz` through HTTPS. The redirect uses the configured hostname. The site also recognizes `/etc/nginx/syncslot/maintenance.on` during database cutover.

Use this configuration where NGINX receives client connections directly. The limit key comes from the connection address, and NGINX replaces client-supplied forwarding headers before sending requests to SyncSlot. A CDN or another upstream proxy changes the peer address. Configure trusted real-IP handling for that topology before using these limits with external traffic. [NGINX request limits](https://nginx.org/en/docs/http/ngx_http_limit_req_module.html) · [NGINX real-IP configuration](https://nginx.org/en/docs/http/ngx_http_realip_module.html)

| Requests | Average per client IP | Burst beyond the first request |
| --- | --- | --- |
| Registration | 10 per minute | 4 |
| Sign-in | 30 per minute | 5 |
| Verification and reset requests and confirmations combined | 10 per minute | 5 |

The proxy returns HTTP 429 and a six-second `Retry-After` when a client exceeds a limit. SyncSlot’s account-level sign-in limit and its separate `Retry-After` still apply. Read-only account routes, sign-out and bookings are outside these account limits. The proxy also rejects bodies larger than 4 KiB.

## Record results on the release host

Run the local suite from the release checkout. On the authorized host, record the revision, TLS hostname, health results, a temporary operator room and booking references, and the observed request-limit responses. Verify account emails in an authorized test inbox using the configured sender. Use a test database during the rehearsal. [Database recovery procedure](database-recovery.md)
