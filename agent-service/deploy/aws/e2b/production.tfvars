# The production install: its own machine, so develop's deploy checks and tests never take a visitor's
# slot. 28672 pages are 56 GiB of the 4xlarge's 64, 56 running 1024 MiB sandboxes, leaving 8 GiB for the host.
stack         = "production"
instance_type = "m8i.4xlarge"
hugepages     = 28672
# The live production volume. EBS grows but never shrinks, so raise this only after modify-volume.
root_volume_size_gb = 400
