# The stack split-shared-host.sh moves (README.md, A stack from before environments): its resources keep the names
# they had (currentbot-host, alias/currentbot-secrets, ...) and become prd's; dev is new.
bots = {
  prd = { name = "currentbot", fixed_address = true }
  dev = {}
}
