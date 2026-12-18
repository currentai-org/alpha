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

variable "extra_decryptors" {
  description = "IAM role ARNs besides the host's that the secrets key lets decrypt, through SSM only. Dev only."
  type        = list(string)
  default     = []
  validation {
    condition     = var.env == "dev" || length(var.extra_decryptors) == 0
    error_message = "Only dev's secrets key may name extra decryptors; prd's stays the host's alone."
  }
  validation {
    condition     = alltrue([for a in var.extra_decryptors : can(regex("^arn:aws:iam::[0-9]{12}:role/.+$", a))])
    error_message = "extra_decryptors takes IAM role ARNs."
  }
}
