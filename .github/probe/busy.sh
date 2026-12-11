#!/usr/bin/env bash
# Probe only: keep the chat model writing, as another person's turn would.
while true; do
	curl -s --max-time 120 "http://$1:8080/v1/chat/completions" -H 'content-type: application/json' -d '{"messages":[{"role":"user","content":"Write a long story about a lighthouse keeper and a storm."}],"max_tokens":600}' -o /dev/null -w 'busy %{http_code}\n' >> busy.log || sleep 1
done
