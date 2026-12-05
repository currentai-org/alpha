# The production install: its own machine, so develop's deploy checks and tests never take a visitor's
# slot. An m8i.xlarge, the develop host's size: 5120 pages are 10 GiB of its 16, ten running 1024 MiB sandboxes,
# leaving 6 GiB for the OS, Docker and Embed. The 4xlarge it replaces peaked at 3 running sandboxes in a month.
stack         = "production"
instance_type = "m8i.xlarge"
hugepages     = 5120
# The live production volume. EBS grows but never shrinks, so raise this only after modify-volume.
root_volume_size_gb = 400
