variable "stack" {
  description = "Which install this is: an environment, optionally with a pool slot from 2 (production-slot2), then optionally a cutover number (develop-2, production-slot2-2). develop keeps the bare name_prefix; any other stack gets its own machine, names and workspace (README, Cutting over to a new machine; Another host in the pool)."
  type        = string
  default     = "develop"
  validation {
    condition     = can(regex("^(develop|production)(-slot([2-9]|[1-9][0-9]))?(-[0-9]+)?$", var.stack))
    error_message = "stack is develop or production, optionally followed by -slot<n> (n from 2) for another host in the pool, then -<n> for a cutover machine."
  }
}

variable "region" {
  description = "The account's region for the hosts. The agent pair must sit in the same one: peering is same-region only."
  type        = string
  default     = "eu-central-1"
}

variable "name_prefix" {
  description = "Names every resource: develop's stack is the prefix itself, any other stack is <prefix>-<stack>. Pass the same value to ci-role/ as e2b_name_prefix. An existing installation passes the prefix its live stacks were built with: any other value plans a new host, which mints a new team key."
  type        = string
  default     = "alpha-e2b"
}

variable "extra_tags" {
  description = "Tags an organization's tag policy requires (owner, cost centre), added to every resource. project, backend and stack are fixed: IAM conditions match them."
  type        = map(string)
  default     = {}
}

variable "state_kms_key" {
  description = "The KMS key OpenTofu encrypts this root's state and plans with: an id, ARN or alias the applying principal may use for GenerateDataKey and Decrypt."
  type        = string
  default     = "alias/tofu-state"
}

variable "ami" {
  description = "An image of this environment's host baked before templates came from sandbox_image, kept for a cutover from one (README). Empty boots Canonical's Ubuntu, and the host builds its template from sandbox_image."
  type        = string
  default     = ""
}

variable "team_key_from_stack" {
  description = "On a cutover from a baked image, the old stack's name (<name_prefix> for develop, <name_prefix>-production, or a numbered one): its team key is read from that stack's SSM parameter, because the image keeps it on disk. Empty mints a new key."
  type        = string
  default     = ""
}

variable "instance_type" {
  description = "The host's EC2 type: a nested-virtualization Intel type (the module's own check)."
  type        = string
  default     = "m8i.xlarge"
}

variable "hugepages" {
  description = "2 MiB pages for running guests: hugepages * 2 MiB / 1024 MiB is how many sandboxes run at once."
  type        = number
  default     = 5120
}

variable "root_volume_size_gb" {
  description = "Root disk in GB. Match the live volume: EBS cannot shrink, so a lower number here fails the apply. develop's volume is 600 GB, production's 400 (production.tfvars)."
  type        = number
  default     = 600
}

variable "sandbox_image" {
  description = "The signed sandbox image the host builds its template from, pinned to its digest: ghcr.io/currentai-org/alpha-sandbox:tree-<hash>@sha256:<digest> (sandbox/deploy/e2b-template/wait-for-image.sh). step2-e2b-host.sh passes this checkout's. Empty leaves a host's template as it is."
  type        = string
  default     = ""
  validation {
    condition     = var.sandbox_image == "" || can(regex("^ghcr\\.io/[a-z0-9-]+/[a-z0-9-]+:tree-[0-9a-f]{16}@sha256:[0-9a-f]{64}$", var.sandbox_image))
    error_message = "sandbox_image is ghcr.io/<owner>/<name>:tree-<16 hex>@sha256:<64 hex>, as wait-for-image.sh prints it."
  }
}

variable "peer_connection_id" {
  description = "Optional primary cross-account / cross-region VPC peering connection ID (pcx-...) requested by a cluster VPC. When set, this root accepts the peering, enables remote DNS resolution, adds the return route, and admits peer_vpc_cidr to ports 3000 and 3002."
  type        = string
  default     = ""
  validation {
    condition     = var.peer_connection_id == "" || can(regex("^pcx-[0-9a-f]+$", var.peer_connection_id))
    error_message = "peer_connection_id must be empty or a valid VPC peering connection ID (pcx-...)."
  }
}

variable "peer_vpc_cidr" {
  description = "IPv4 CIDR of the primary peered cluster VPC. Required when peer_connection_id is set; must not overlap the E2B VPC or internal sandbox networks."
  type        = string
  default     = ""
  validation {
    condition = var.peer_vpc_cidr == "" ? true : (
      can(cidrhost(var.peer_vpc_cidr, 0))
      ? (
        tonumber(split("/", var.peer_vpc_cidr)[1]) >= 16
        ? !contains(["10.10", "10.11", "10.12"], join(".", slice(split(".", cidrhost(var.peer_vpc_cidr, 0)), 0, 2)))
        : alltrue([
          for o in [10, 11, 12] :
          cidrhost("10.${o}.0.0/${split("/", var.peer_vpc_cidr)[1]}", 0) != cidrhost(var.peer_vpc_cidr, 0)
        ])
      )
      : false
    )
    error_message = "peer_vpc_cidr must be empty or an IPv4 CIDR that does not overlap the E2B VPC or internal sandbox /16 ranges."
  }
}

variable "secondary_peer_connection_id" {
  description = "Optional secondary VPC peering connection ID (pcx-...) so a second cluster can share this E2B host privately over VPC peering."
  type        = string
  default     = ""
  validation {
    condition     = var.secondary_peer_connection_id == "" || can(regex("^pcx-[0-9a-f]+$", var.secondary_peer_connection_id))
    error_message = "secondary_peer_connection_id must be empty or a valid VPC peering connection ID (pcx-...)."
  }
}

variable "secondary_peer_vpc_cidr" {
  description = "IPv4 CIDR of the secondary peered cluster VPC. Required when secondary_peer_connection_id is set; must not overlap the E2B VPC or internal sandbox networks."
  type        = string
  default     = ""
  validation {
    condition = var.secondary_peer_vpc_cidr == "" ? true : (
      can(cidrhost(var.secondary_peer_vpc_cidr, 0))
      ? (
        tonumber(split("/", var.secondary_peer_vpc_cidr)[1]) >= 16
        ? !contains(["10.10", "10.11", "10.12"], join(".", slice(split(".", cidrhost(var.secondary_peer_vpc_cidr, 0)), 0, 2)))
        : alltrue([
          for o in [10, 11, 12] :
          cidrhost("10.${o}.0.0/${split("/", var.secondary_peer_vpc_cidr)[1]}", 0) != cidrhost(var.secondary_peer_vpc_cidr, 0)
        ])
      )
      : false
    )
    error_message = "secondary_peer_vpc_cidr must be empty or an IPv4 CIDR that does not overlap the E2B VPC or internal sandbox /16 ranges."
  }
}
