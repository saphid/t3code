# Reach a private host through a T3 Code gateway

Use this when a machine can dial out but cannot accept inbound connections. Run a gateway on a machine both the private host and your devices can reach. A tailnet address works if both sides can reach it. Each private host opens one persistent connection to each of up to two gateways.

The gateway forwards the private host's entire HTTPS service, including the web app and WebSockets. **Anyone who can reach a forwarded port can reach the T3 sign-in surface.** Restrict access with your firewall. Your devices still pair with the private host, which enforces permissions and holds the HTTPS key. Use a gateway and DNS you trust. The gateway sees connections, timing and sizes, can interrupt service, and could impersonate the host if it could obtain a certificate your devices accept for the same name.

## Prepare the names and keys

This example uses a gateway at `192.0.2.10`. Replace it with an address on that machine. Point `desk-a.example.org` at the gateway. Give each private machine a distinct DNS name and TCP port. Cookies can cross ports on the same hostname.

1. On the private host, install a client-trusted HTTPS certificate and key for `desk-a.example.org`. Keep the key there. For two gateways, include both public names in this certificate.
2. Use a separate private CA for the link between the servers. Issue a server certificate for `desk-a.example.org` to the gateway and a unique client certificate to the private host. Keep this CA separate from the roots your devices trust for HTTPS. Use PEM files with unencrypted keys readable only by the account running T3 Code.
3. Get the private host's client certificate fingerprint with `openssl x509 -in /etc/t3/client.pem -noout -sha256 -fingerprint`. Copy the uppercase colon-separated value after the equals sign into the gateway configuration. Verify it over a trusted channel.

## Start the gateway

Save this as `/etc/t3/gateway.json` on the gateway. Allow the private host to reach TCP port 9443 and client devices to reach TCP port 8443. Use TCP passthrough if there is a load balancer.

```json
{
  "gateway": {
    "bind": "192.0.2.10",
    "controlPort": 9443,
    "cert": "/etc/t3/control.pem",
    "key": "/etc/t3/control.key",
    "ca": "/etc/t3/private-ca.pem",
    "routes": [{ "port": 8443, "clientFingerprint": "REPLACE_WITH_SHA256_FINGERPRINT" }]
  }
}
```

Run `t3 serve --host 127.0.0.1 --gateway-config /etc/t3/gateway.json`. The gateway's own T3 environment stays on loopback. For more hosts, add a route with a unique port and fingerprint for each. The control certificate must cover all their names.

## Publish the private host

Save this as `/etc/t3/publish.json` on the private machine. Use an HTTPS origin without a trailing slash. The host connects to its DNS name on the control port.

```json
{
  "publish": {
    "cert": "/etc/t3/https-fullchain.pem",
    "key": "/etc/t3/https.key",
    "gateways": [
      {
        "origin": "https://desk-a.example.org:8443",
        "controlPort": 9443,
        "ca": "/etc/t3/private-ca.pem",
        "cert": "/etc/t3/client.pem",
        "key": "/etc/t3/client.key"
      }
    ]
  }
}
```

Run `t3 serve --host 127.0.0.1 --gateway-config /etc/t3/publish.json`. Both roles can share one file on a machine that also forwards other hosts. Only use trusted configuration files with absolute paths. Both roles require a managed policy that permits remote clients, if a policy is installed.

## Pair and test failover

From another terminal on the private host, generate a one-time link for the device. Use the same `--base-dir` as the server if you set one.

```sh
t3 auth pairing create --base-url https://desk-a.example.org:8443
```

Use the link to add this environment in your app. Keep the link private. For a backup, set up a second gateway with a different hostname, add its entry to `publish.gateways`, and restart the private host. Mint a fresh link with the second origin. In **Settings → Environments**, use **Add route** on the same machine. Keep any preferred LAN or tailnet address above the gateways.

Open a thread from a client that can reach both gateways. Stop the active gateway and check that the machine reconnects through the other address. A browser tab served by the unavailable address still needs that address to reload the page. Use the hosted web app or an installed client for an independent front end. Remote uploads are limited to 50 MiB.

## Stop or rotate access

Restart without `--gateway-config` to stop all forwarding or publishing. To remove a single route or rotate keys, edit the affected files and restart the affected servers. Update the pinned fingerprint when you replace a client certificate. Removing a route leaves existing sessions valid on other routes. Revoke unwanted sessions on the private host under **Settings → Sharing & access**.
