# Using lightshell from another computer or a phone

[← Back to the README](../README.md)

## Using it from another computer

By default only the computer running the server can connect. Other computers
are let in one network at a time: you allow a network once, and from then on
the server listens there whenever this computer is on it. On a network you have
not allowed, such as a café's, it does not listen at all.

There are three ways to allow the network the computer is on:

- **On the terminal.** Started in a terminal on a network it has not seen,
  `npm start` asks whether other computers on it may connect. The answer is
  remembered, yes or no, so each network is asked about once.
- **In the web app**, on the computer running the server: **Network** at the
  bottom of the sidebar lists the networks, with Allow, Block and Forget.
- **With `--lan`**, for a server started without a terminal:

  ```
  npm start -- --lan
  ```

  It allows the networks the computer is on at that moment and remembers them.

A wrong answer is easy to change. On the terminal:

```
npm run networks
```

lists the networks with what was decided about each, and lets you allow, block
or forget one (forgetting makes lightshell ask again). It can be run while the
server is running, which follows within a few seconds; blocking a network
cuts the connections made over it. The Network box in the web app does the
same. If someone you do not trust may have signed in while a network was open,
change the password as well: that signs every other browser out.

Other computers sign in with a password, so allowing a network needs one. The
terminal question and `--lan` ask for it when none is set; you can also set it
beforehand:

```
npm start -- --set-password
```

The server prints the address to open for each network it serves, and the
Network box in the sidebar shows it too. When the computer announces a name on
the network (Bonjour, Avahi, Windows), the address uses it, such as
`http://laptop.local:7433/`, which stays the same when the router hands out
another number; the numeric address is shown next to it for devices that do
not find the name. **QR code** in the Network box shows the numeric address as
a code to open with a phone's camera.

The sign-in box takes the password (or the access token); the browser
remembers the sign-in, so you type it once per browser.

- A network is recognised by the hardware address of its router, not by its
  address range, so another network handing out the same `192.168.x.x`
  addresses is still a new one. The server notices within a few seconds when
  the computer moves, and stops listening until that network is allowed too.
- Someone who knows your router's hardware address can imitate your network.
  They still need the password; pick a good one.
- Removing the password closes every network until one is set again.
- Which networks are allowed can be changed only from the computer running
  the server (an SSH tunnel counts).
- `--host <address>` turns all of this off and listens on that one address
  instead; `--host 0.0.0.0` is every network interface, allowed or not. Use it
  when the computer has no router to recognise a network by.
- `--set-password` asks twice without showing the text, stores only a salted
  hash, and exits. In scripts, put the password in `LIGHTSHELL_PASSWORD`.
  `--clear-password` removes it.
- The password can also be set, changed or removed in the web app, from the
  link at the bottom of the sidebar. Changing or removing one asks for the
  current password; the access token does not stand in for it.
- Changing or removing the password replaces the access token, which signs
  every browser out except the one it was changed from.
- After 5 wrong passwords, password sign-in pauses for 30 seconds, doubling up
  to 15 minutes. The access token keeps working meanwhile.
- Your firewall may ask to allow the port.

## Plain HTTP stays on your network

Plain HTTP is answered only for the computer running the server and the
networks it is directly connected to (the same subnet as one of its network
interfaces). A connection from anywhere else, for example through a port
forwarded on your router, gets a refusal that says what to do instead:

- **SSH tunnel**: `ssh -L 7433:localhost:7433 you@server`, then open
  `http://localhost:7433/`. The tunnel arrives as the server's own computer,
  so nothing else is needed.
- **HTTPS**: start the server with `--https`, and it also listens for HTTPS,
  which is accepted from anywhere:

  ```
  npm start -- --lan --https
  ```

  HTTPS uses port 7443 (`--https-port`). With `--https` alone, lightshell
  makes its own certificate (it needs the `openssl` program, which Linux and
  Git for Windows have) and keeps it in `tls` inside the data folder. Browsers
  do not know that certificate, so the first visit shows a warning; the server
  prints the certificate's SHA-256 fingerprint at start-up, and that is what to
  compare before accepting. To avoid the warning, pass a certificate for a
  domain you own, for example one from Let's Encrypt:
  `--cert fullchain.pem --key privkey.pem`. lightshell does not renew those.

If you reach the server over a VPN whose addresses are not on the server's own
subnet (Tailscale, WireGuard), list that network as trusted:
`--trust 100.64.0.0/10`. Several networks are separated by commas.

Two limits to know: on your own network the password still travels
unencrypted, which is the trade this rule makes; and a proxy on your network
that forwards outside traffic to lightshell over plain HTTP makes that traffic
look local.

| Flag | Variable | Default |
|---|---|---|
| `--lan` | | off |
| `--https` | `LIGHTSHELL_HTTPS=1` | off |
| `--cert`, `--key` | `LIGHTSHELL_CERT`, `LIGHTSHELL_KEY` | none |
| `--https-port` | `LIGHTSHELL_HTTPS_PORT` | `7443` |
| `--trust` | `LIGHTSHELL_TRUST` | none |
