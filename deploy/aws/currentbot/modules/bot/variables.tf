variable "env" {
  description = "dev or prd. It names the bot (currentbot-<env>) on the host and in SSM."
  type        = string
  validation {
    condition     = contains(["dev", "prd"], var.env)
    error_message = "env is dev or prd."
  }
}

variable "name" {
  description = "The AWS resources' names (role, key alias, security group, buckets). Null: currentbot-<env>. Only a stack adopted from before environments sets it, so its resources are kept rather than replaced."
  type        = string
  default     = null
}

variable "region" {
  type = string
}

variable "vpc_cidr" {
  description = "This environment's own VPC. Null: 10.50.0.0/24 for prd, 10.51.0.0/24 for dev. Nothing peers with it."
  type        = string
  default     = null
}

variable "instance_type" {
  description = "x86_64, because release.sh ships an amd64 image. 2 GiB: the container is capped at 1 GiB and runs near 100 MB."
  type        = string
}

variable "data_gb" {
  description = "The encrypted volume that holds HERMES_HOME: sessions, the session database and the guard's ledger."
  type        = number
}

variable "data_snapshot" {
  description = "A snapshot to create the data volume from, or null for an empty one. Read only when the volume is created."
  type        = string
  default     = null
}

variable "fixed_address" {
  description = "Give the host one Elastic IP, kept when the host is replaced. False: whatever public address the subnet assigns."
  type        = bool
  default     = false
}

variable "private_link_to" {
  description = "The public IPv4 address of one server this host may dial over WireGuard (UDP 51820). Null: HTTPS is the only way out."
  type        = string
  default     = null
}

variable "host_parameters" {
  description = "Names under /currentbot-<env>/ that only the host's root reads, such as a registry token for docker login. The host's policy allows them; the bot never gets them and release.sh does not write them."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for k in var.host_parameters : can(regex("^[A-Z][A-Z0-9_]*$", k))])
    error_message = "host_parameters holds parameter names such as GHCR_PULL_TOKEN: no path and no wildcard."
  }
}

variable "ami" {
  description = "Empty: the newest Amazon Linux 2023 for x86_64 at the first apply, then kept (a new one is a -replace)."
  type        = string
}

variable "tags" {
  type = map(string)
}

variable "permissions_boundary_arn" {
  type = string
}

variable "iam_path" {
  type = string
}

variable "alarm_topic_arn" {
  description = "The SNS topic every alarm of this bot notifies (the root's alerting.tf)."
  type        = string
}
