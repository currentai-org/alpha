# The stack split-shared-host.sh moves (README.md, A stack from before environments): its resources keep the names
# they had (currentbot-host, alias/currentbot-secrets, ...) and become prd's; dev is new.
# prd's host pulls the bot's image from ghcr.io by digest, so its root logs in with a read-only package token it reads
# from /currentbot-prd/GHCR_PULL_TOKEN. dev's host has no registry login.
bots = {
  prd = { name = "currentbot", fixed_address = true, host_parameters = ["GHCR_PULL_TOKEN"] }
  dev = {}
}
