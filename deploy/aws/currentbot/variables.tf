variable "region" {
  type    = string
  default = "eu-central-1"
}

variable "bots" {
  description = "The environments this account runs, dev and/or prd, each on its own host. The organization's production account runs prd (the default), its development account dev (-var 'bots={dev={}}')."
  type = map(object({
    # Null: currentbot-<env>. Only for a stack adopted from before environments (modules/bot, var.name).
    name = optional(string)
    # The bot's own VPC. Null: 10.50.0.0/24 for prd, 10.51.0.0/24 for dev. Nothing peers with it.
    vpc_cidr = optional(string)
    # x86_64, because release.sh ships an amd64 image. 2 GiB: the container is capped at 1 GiB and runs near 100 MB.
    instance_type = optional(string, "t3.small")
    # The encrypted volume that holds HERMES_HOME: sessions, the session database and the guard's ledger.
    data_gb = optional(number, 5)
    # Empty: the newest Amazon Linux 2023 for x86_64 at the first apply, then kept (a new one is a -replace).
    ami = optional(string, "")
    # A snapshot to create the data volume from (split-shared-host.sh). Read only when the volume is created.
    data_snapshot = optional(string)
    # One outbound address that outlives the host, for a Slack app whose IP allow-list names it.
    fixed_address = optional(bool, false)
    # The one server the host may dial over WireGuard, by its public IPv4 address (README.md, A private link to one server).
    private_link_to = optional(string)
    # Parameters only the host's root reads, beside the bot's own (modules/bot, var.host_parameters).
    host_parameters = optional(list(string), [])
  }))
  default = { prd = {} }
  validation {
    condition     = length(var.bots) > 0 && alltrue([for k in keys(var.bots) : contains(["dev", "prd"], k)])
    error_message = "bots names dev and/or prd."
  }
  validation {
    condition     = alltrue([for b in values(var.bots) : b.private_link_to == null ? true : can(regex("^[0-9]+([.][0-9]+){3}$", b.private_link_to)) && can(cidrhost("${b.private_link_to}/32", 0))])
    error_message = "private_link_to is one IPv4 address, without a mask."
  }
}

variable "extra_tags" {
  type    = map(string)
  default = {}
}

variable "permissions_boundary_arn" {
  description = "A permissions boundary the organization requires on every role, or null."
  type        = string
  default     = null
}

variable "iam_path" {
  description = "The path the organization requires on every role (docs/aws-org-standup.md, <guardrail-args>)."
  type        = string
  default     = "/"
}

variable "alert_email" {
  description = "An address subscribed to the alerts topic, or null. Email asks the address to confirm before it delivers."
  type        = string
  default     = null
}

variable "slack_destination_arn" {
  description = "The EventBridge API destination slack-destination.sh printed, or null for no Slack delivery (README, Slack)."
  type        = string
  default     = null
}

variable "slack_alert_envs" {
  description = "The environments whose alarm changes go to Slack, when slack_destination_arn is set. Each must be a key of bots."
  type        = list(string)
  default     = ["prd"]
  validation {
    condition     = var.slack_destination_arn == null || alltrue([for e in var.slack_alert_envs : contains(keys(var.bots), e)])
    error_message = "Every slack_alert_envs entry must be an environment in bots."
  }
}
