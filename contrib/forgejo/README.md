# A Forgejo for Mjolnir sessions

Mjolnir's container sessions never see your checkout: they clone the project
from its network remote. That remote does not have to be GitHub. This is a
small [Forgejo](https://forgejo.org) on the machine that runs Mjolnir, so a
new project needs no GitHub repository, and sessions can clone private
repositories and push their branches to it.

It runs as rootless Podman under a systemd user unit (Quadlet), keeps its data
in one folder you own, and listens on one private address. About ten minutes.

## 1. Pick the address

Sessions reach Forgejo from inside their containers, so it needs an address
the containers can reach that is not loopback (Mjolnir refuses `localhost` and
`127.0.0.1` remotes: inside a container they mean the container). Use this
machine's address on a private network, such as its WireGuard or LAN address.
Below it is `192.0.2.10`; use yours everywhere it appears.

Rootless Podman containers on the same machine reach the host's own addresses,
so no firewall rule is needed for local sessions. To let other machines in
(sessions on a remote container host, your laptop's browser), open port 3000
for them, for example with ufw:

    sudo ufw allow in on wg0 from 192.0.2.20 to 192.0.2.10 port 3000 proto tcp

## 2. Start Forgejo

    mkdir -p ~/.config/containers/systemd ~/.local/share/forgejo/data
    chmod 700 ~/.local/share/forgejo
    sed 's/192\.0\.2\.10/YOUR.ADDRESS/g' forgejo.container > ~/.config/containers/systemd/forgejo.container
    systemctl --user daemon-reload
    systemctl --user start forgejo
    curl -s -o /dev/null -w '%{http_code}\n' http://YOUR.ADDRESS:3000/    # 200

`forgejo.container` (beside this file) sets Forgejo up from environment
variables, with no install page:

- registration is off, and nothing is visible without signing in;
- new repositories are private; one made by a push takes the pushed branch
  as its default branch (`main` for one made in the web interface);
- `git push` to a name that does not exist yet creates the repository, so a
  project is published with an ordinary push and tokens need no account
  permissions;
- SSH is off: Git goes over HTTP with tokens.

The unit starts with your user session. For it to run while you are logged
out, `loginctl enable-linger $USER`.

## 3. Create your account and two tokens

    umask 077; mkdir -p ~/.config/forgejo
    openssl rand -base64 24 > ~/.config/forgejo/admin-password
    podman exec forgejo forgejo admin user create --admin --username "$USER" \
        --email "$USER@localhost.invalid" --password "$(cat ~/.config/forgejo/admin-password)" \
        --must-change-password=false
    podman exec forgejo forgejo admin user generate-access-token --username "$USER" \
        --token-name host --scopes write:repository,read:user --raw > ~/.config/forgejo/host-token
    podman exec forgejo forgejo admin user generate-access-token --username "$USER" \
        --token-name mjolnir-sessions --scopes write:repository --raw > ~/.config/forgejo/session-token

Two tokens so either can be revoked alone (Forgejo: Settings, Applications):
`host-token` is for you and your own tools on this machine, `session-token` is
the one Mjolnir hands to sessions. Both can read and write repositories and
nothing else.

## 4. Let Git on this machine use it

Pushes from your shell, and Mjolnir's own look at a remote before it creates a
session, use this machine's Git. Give it the host token for this server only:

    git config --global 'credential.http://YOUR.ADDRESS:3000.helper' \
        '!f() { test "$1" = get && printf "username=git\npassword=%s\n" "$(cat ~/.config/forgejo/host-token)"; }; f'

## 5. Let sessions use it

In Mjolnir's `config.toml` (`~/.config/mjolnir/config.toml`):

    [[git.credentials]]
    url = "http://YOUR.ADDRESS:3000/"
    token_path = "~/.config/forgejo/session-token"

The daemon reads the file each time it needs the token, so this takes effect
for the next session without a restart. See the documentation's "Credentials
for other Git forges" for what a session gets and when.

`http://` sends the token unencrypted between machines. On one machine, or
over WireGuard (which encrypts the traffic itself), that is fine; elsewhere put
Forgejo behind HTTPS.

## 6. A new project

    cd ~/projects/my-idea
    git init
    git add -A && git commit -m "Initial commit"
    git remote add origin http://YOUR.ADDRESS:3000/$USER/my-idea.git
    git push -u origin HEAD

The push creates `my-idea` on Forgejo, private. Now
`mj new --target podman --project-directory . "..."` works, and the session can
push branches back (`git push` in the session publishes its branch).

## For agents: `forgejo-repo`

`forgejo-repo` (beside this file) checks a new repository name and sets a
repository's description, reading the token itself, so an agent can publish a
project without being able to read the token. `contrib/pi-mj`'s skill uses it
when it is on the PATH:

    printf 'http://YOUR.ADDRESS:3000/%s\n' "$USER" > ~/.config/forgejo/url
    ln -s "$PWD/forgejo-repo" ~/.local/bin/forgejo-repo
    forgejo-repo check my-idea     # prints the clone URL if the name is free
    forgejo-repo describe my-idea "One line about the project"

It uses `~/.config/forgejo/host-token` (or `FORGEJO_TOKEN_FILE`) and passes
it to curl on standard input, never on the command line.

## Looking after it

- **Upgrade:** change the image tag in
  `~/.config/containers/systemd/forgejo.container` (read Forgejo's release
  notes first), then `systemctl --user daemon-reload && systemctl --user restart forgejo`.
- **Back up:** `~/.local/share/forgejo/` holds everything (repositories, the
  SQLite database, settings). Stop the unit first for a consistent copy.
- **Logs:** `journalctl --user -u forgejo`.
- **Remove:** `systemctl --user stop forgejo`, delete the unit file, then
  `systemctl --user daemon-reload`; the data folder stays until you delete it.
