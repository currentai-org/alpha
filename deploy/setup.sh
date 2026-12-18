#!/usr/bin/env bash
# Writes deploy/.env for a first start. It asks three things first: what may leave this machine, which
# accounts you already have, and whether you will pay. Then it reads this machine's CPUs and memory, which
# only rule local choices in or out, and recommends one choice per piece from features.tsv (generated from
# features.json), with what each costs and what is lost when a piece is off. Accept it, or pick per piece.
# It writes fresh random secrets with the choices, and never overwrites an existing .env.
#
#   ./setup.sh                                          # asks
#   ALPHA_PRESET=box-provider ALPHA_KEYS=mistral ALPHA_API_KEY=... ./setup.sh
#   ALPHA_PRESET=laptop-offline ./setup.sh             # nothing leaves this machine, no accounts, no money
#
# Every answer can come from the environment, so a script can run it:
#   ALPHA_PRESET    laptop-offline, box-provider or my-cloud: saved answers to the three questions (my-cloud:
#                   your model server, Postgres and bucket, whose details it then asks for)
#   ALPHA_LEAVE     nothing, or providers (turns and searches may go to the providers you have accounts with)
#   ALPHA_KEYS      the accounts you have, comma-separated: mistral, own-model-server, postgres, s3, hf
#   ALPHA_PAY       yes or no
#   ALPHA_UPLOADS   screen, off, unscanned or hma: whether people may upload pictures and files, and how they are checked
#                   for child sexual abuse material (unset with no terminal to ask on: off). hma takes
#                   ALPHA_CSAM_SCAN_URL and, if it needs one, ALPHA_CSAM_SCAN_TOKEN
#   ALPHA_PICK      your own choice for some pieces, as piece=choice,...: e.g. safety=shieldstral,search=off
#   ALPHA_API_KEY   the chat provider's key; ALPHA_BASE_URL for own-model-server; ALPHA_MODELS the allowlist
#                   and ALPHA_MODELS_TOOLS=yes|no, whether those models call tools (yes when unset)
#   ALPHA_TASK_MODEL the model for side calls (titles, whether to search); the first Mistral Small listed when unset
#   ALPHA_DATABASE_URL, ALPHA_S3_ENDPOINT, ALPHA_S3_BUCKET, ALPHA_S3_REGION, ALPHA_S3_ACCESS_KEY,
#   ALPHA_S3_SECRET_KEY, ALPHA_HF_TOKEN  the details of the accounts it uses
# The older ALPHA_PROVIDER=mistral|other still works: it stands for that one account, and
# ALPHA_SEARCH=off for search=off.
set -euo pipefail
cd "$(dirname "$0")"

[ ! -e .env ] || { echo "deploy/.env exists; move it away to start over. Nothing written." >&2; exit 2; }
[ ! -e config/models.json ] || { echo "deploy/config/models.json exists; move it away to start over. Nothing written." >&2; exit 2; }
command -v openssl >/dev/null || { echo "setup.sh needs openssl" >&2; exit 2; }
[ -r features.tsv ] || { echo "setup.sh needs features.tsv beside it" >&2; exit 2; }
[ -r presets.tsv ] || { echo "setup.sh needs presets.tsv beside it" >&2; exit 2; }

say() { printf '%s\n' "$*" >&2; }
tty=0
[ -t 0 ] && tty=1
ask() { # ask VAR "prompt" [secret]
	local __v
	[ "$tty" = 1 ] || { say "set $1 (no terminal to ask on)"; exit 2; }
	if [ -n "${3:-}" ]; then read -rsp "$2" __v; echo >&2; else read -rp "$2" __v; fi
	printf -v "$1" '%s' "$__v"
}
has() { case ",$1," in *",$2,"*) return 0 ;; esac; return 1; } # has LIST ITEM

# --- The three questions, or a preset's saved answers -----------------------------------------------
leave=${ALPHA_LEAVE:-} keys=${ALPHA_KEYS-} pay=${ALPHA_PAY:-} keys_set=${ALPHA_KEYS+set}
case "${ALPHA_PROVIDER:-}" in
	mistral) [ -n "$keys_set" ] || { keys=$ALPHA_PROVIDER keys_set=set; } ;;
	other) [ -n "$keys_set" ] || { keys=own-model-server keys_set=set; } ;;
	"") ;;
	*) say "ALPHA_PROVIDER is mistral or other, not '$ALPHA_PROVIDER'"; exit 2 ;;
esac
[ -z "${ALPHA_PROVIDER:-}" ] || { leave=${leave:-providers}; pay=${pay:-yes}; }
# A preset's answers come from presets.tsv (generated from features.json); what you set yourself wins.
if [ -n "${ALPHA_PRESET:-}" ]; then
	preset_row=$(awk -F'\t' -v p="$ALPHA_PRESET" '!/^#/ && $1 == p' presets.tsv)
	if [ -z "$preset_row" ]; then
		say "ALPHA_PRESET is $(awk -F'\t' '!/^#/ { printf "%s%s", s, $1; s = ", " }' presets.tsv), not '$ALPHA_PRESET'"
		exit 2
	fi
	IFS=$'\t' read -r _ p_leave p_pay p_keys p_picks <<< "$preset_row"
	leave=${leave:-$p_leave} pay=${pay:-$p_pay}
	[ -n "$keys_set" ] || [ "$p_keys" = "?" ] || { keys=${p_keys#-} keys_set=set; }
	# A pick (my-cloud's own database and bucket, which would otherwise lose to the bundled ones that come
	# first in features.json) applies unless ALPHA_PICK already names that piece.
	if [ "$p_picks" != - ]; then
		IFS=, read -ra p_pick_list <<< "$p_picks"
		for pick in "${p_pick_list[@]}"; do
			case ",${ALPHA_PICK:-}" in *,"${pick%%=*}"=*) ;; *) ALPHA_PICK=${ALPHA_PICK:+$ALPHA_PICK,}$pick ;; esac
		done
	fi
fi

if [ -z "$leave" ]; then
	say "1. What may leave this machine?"
	say "  1) Nothing: no model provider, no search engine"
	say "  2) Turns and searches, to the providers I have accounts with"
	ask a "[2]: "
	case "${a:-2}" in 1) leave=nothing ;; 2) leave=providers ;; *) say "pick 1 or 2"; exit 2 ;; esac
fi
case "$leave" in nothing | providers) ;; *) say "ALPHA_LEAVE is nothing or providers, not '$leave'"; exit 2 ;; esac

accounts=(mistral own-model-server postgres s3 hf)
labels=("a Mistral API key (console.mistral.ai)"
	"an OpenAI-compatible model server of your own" "a Postgres database of your own"
	"an S3-compatible bucket" "a Hugging Face token")
if [ -z "$keys_set" ] && [ "$leave" = providers ]; then
	say "2. Which of these do you already have? Numbers separated by spaces; empty for none."
	for i in "${!accounts[@]}"; do say "  $((i + 1))) ${labels[$i]}"; done
	ask a ": "
	for n in $a; do
		case "$n" in [1-5]) keys="${keys:+$keys,}${accounts[$((n - 1))]}" ;; *) say "pick numbers 1 to 5"; exit 2 ;; esac
	done
fi
[ "$leave" = providers ] || keys=""

if [ -z "$pay" ]; then
	if [ "$leave" = nothing ]; then pay=no; else
		say "3. Will you pay a provider for what you use (per token, per GB)?"
		ask a "[Y/n]: "
		case "${a:-y}" in [Yy]*) pay=yes ;; *) pay=no ;; esac
	fi
fi
case "$pay" in yes | no) ;; *) say "ALPHA_PAY is yes or no, not '$pay'"; exit 2 ;; esac

# Uploads are never left to a default the operator did not see: on with the explicit-image screen on this
# machine (the answer offered first), off, on with no scan, or on with a hash-matching scanner.
uploads=${ALPHA_UPLOADS:-}
if [ -z "$uploads" ]; then
	if [ "$tty" = 1 ]; then
		say "4. May people upload pictures and files? Each picture can be checked for child sexual abuse material (CSAM)."
		say "  1) Yes, each picture checked on this machine by an explicit-image screen (no hash bank, nothing leaves; you still own detecting and reporting CSAM)"
		say "  2) No: uploads off"
		say "  3) Yes, with no scan: you own detecting and reporting CSAM"
		say "  4) Yes, checked by a hash-matching scanner you run (HMA)"
		ask a "[1]: "
		case "${a:-1}" in 1) uploads=screen ;; 2) uploads=off ;; 3) uploads=unscanned ;; 4) uploads=hma ;; *) say "pick 1, 2, 3 or 4"; exit 2 ;; esac
	else
		uploads=off
		say "ALPHA_UPLOADS is unset and there is no terminal to ask on, so uploads stay off."
	fi
fi
case "$uploads" in screen | off | unscanned | hma) ;; *) say "ALPHA_UPLOADS is screen, off, unscanned or hma, not '$uploads'"; exit 2 ;; esac

# --- This machine: CPUs and memory, the smaller of what this shell and Docker each see --------------
cpus=$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 0)
ram_mb=0
if [ -r /proc/meminfo ]; then ram_mb=$(awk '/^MemAvailable:/{print int($2 / 1024)}' /proc/meminfo); fi
# A memory limit on this shell's cgroup, or any above it (a container, a systemd slice), caps it too.
if [ -r /proc/self/cgroup ]; then
	cg=/sys/fs/cgroup$(awk -F: '$1 == "0" {print $3}' /proc/self/cgroup)
	while [ -n "$cg" ] && [ "$cg" != /sys/fs ]; do
		if [ -r "$cg/memory.max" ] && [ "$(cat "$cg/memory.max")" != max ]; then
			lim=$(($(cat "$cg/memory.max") / 1048576))
			[ "$ram_mb" -gt 0 ] && [ "$ram_mb" -le "$lim" ] || ram_mb=$lim
		fi
		cg=${cg%/*}
	done
fi
if dinfo=$(docker info --format '{{.NCPU}} {{.MemTotal}}' 2>/dev/null); then
	read -r dcpus dmem <<<"$dinfo"
	dmem=$((dmem / 1048576))
	if [ "$cpus" = 0 ] || [ "$dcpus" -lt "$cpus" ]; then cpus=$dcpus; fi
	if [ "$ram_mb" = 0 ] || [ "$dmem" -lt "$ram_mb" ]; then ram_mb=$dmem; fi
fi
unsure=""
if [ "$cpus" = 0 ] || [ "$ram_mb" = 0 ]; then
	unsure="could not read this machine's CPUs or memory, so this assumes 2 CPUs and 2 GB"
	cpus=2 ram_mb=2048
fi

# --- The manifest, one row per choice ---------------------------------------------------------------
F=() N=() REQ=() NEEDS=() OFF=() P=() WHERE=() WHAT=() RAM=() CPU=() KEYS=() ACCT=() LEAVES=() MONEY=() DATA=() OPEN=() SETUP=() SHORT=() CONTRACT=() REACHED=()
while IFS=$'\t' read -r f n req needs off p where what ram cpu k acct lv money data open setup short contract reached; do
	case "$f" in "#"* | "") continue ;; esac
	F+=("$f") N+=("$n") REQ+=("$req") NEEDS+=("$needs") OFF+=("$off") P+=("$p") WHERE+=("$where") WHAT+=("$what")
	RAM+=("$ram") CPU+=("$cpu") KEYS+=("$k") ACCT+=("$acct") LEAVES+=("$lv") MONEY+=("$money") DATA+=("$data") OPEN+=("$open")
	SETUP+=("$setup") SHORT+=("$short") CONTRACT+=("$contract") REACHED+=("$reached")
done <features.tsv
features=() # the pieces, in the manifest's order (its rows come grouped by piece)
for f in "${F[@]}"; do [ "${#features[@]}" -gt 0 ] && [ "${features[${#features[@]} - 1]}" = "$f" ] || features+=("$f"); done

pick_of() { # the ALPHA_PICK choice for a piece, if any; uploads come from question 4
	local kv
	[ "$1" = uploads ] && { echo "$uploads"; return; }
	for kv in ${ALPHA_PICK:+${ALPHA_PICK//,/ }}; do [ "${kv%%=*}" = "$1" ] && { echo "${kv#*=}"; return; }; done
	[ "$1" = search ] && [ "${ALPHA_SEARCH:-on}" = off ] && echo off
	return 0
}
gb() { awk -v m="$1" 'BEGIN { printf "%.1f GB", m / 1024 }'; }

# Each piece's choice: the first row, in the manifest's order, that the answers and this machine allow and
# that setup.sh can write. Memory is spent as each piece is chosen, after the base's 512 MB.
left=$((ram_mb - 512)) spent="the base"
chosen=() why=()
for f in "${features[@]}"; do
	c="" reasons=""
	want=$(pick_of "$f")
	for i in "${!F[@]}"; do
		[ "${F[$i]}" = "$f" ] || continue
		r=""
		if [ -n "$want" ]; then
			[ "${P[$i]}" = "$want" ] && [ -z "$c" ] && c=$i
			continue
		fi
		if [ "${LEAVES[$i]}" = 1 ] && [ "$leave" = nothing ]; then r="it would leave this machine"
		elif [ "${KEYS[$i]}" != - ] && ! has "$keys" "${KEYS[$i]%%,*}"; then r="it needs ${ACCT[$i]}"
		# A server of your own is offered either way: who pays for it is your business, not a provider's bill.
		elif [ "$pay" = no ] && [ "${MONEY[$i]}" != none ] && [ "${KEYS[$i]%%,*}" != own-model-server ]; then r="it costs money"
		elif [ "${P[$i]}" = local-only ] && [ "$leave" != nothing ]; then r="only when nothing may leave"
		elif [ "${SETUP[$i]}" = "setup.sh, if chosen" ]; then r="off unless you choose it: ALPHA_PICK=$f=${P[$i]}, or c at the prompt"
		elif [ "${SETUP[$i]}" != setup.sh ]; then r="by hand: ${SETUP[$i]}"
		# Memory left can be below zero on a busy machine; a piece that needs none (the bundled database, the
		# files volume) still fits there.
		elif [ "${WHERE[$i]}" = local ] && { [ "${RAM[$i]}" -gt "$((left < 0 ? 0 : left))" ] || [ "${CPU[$i]}" -gt "$cpus" ]; }; then
			r="it doesn't fit: it needs $(gb "${RAM[$i]}") and ${CPU[$i]} CPUs, and $(gb "$((left < 0 ? 0 : left))") and $cpus CPUs are left beside $spent"
			[ "${SHORT[$i]}" = - ] || r="$r. ${SHORT[$i]}"
		fi
		if [ -z "$r" ] && [ -z "$c" ]; then c=$i
		elif [ -n "$r" ]; then reasons="$reasons|${WHAT[$i]}: $r"
		fi
	done
	if [ -n "$want" ] && [ "$want" != off ] && [ -z "$c" ]; then say "ALPHA_PICK: $f has no choice '$want'"; exit 2; fi
	# A piece that needs another one (the reranker scores search results) is off when that one is.
	if [ -n "$c" ] && [ "${NEEDS[$c]}" != - ]; then
		need=${NEEDS[$c]}
		for j in "${!features[@]}"; do
			if [ "${features[$j]}" = "$need" ] && [ -z "${chosen[$j]}" ]; then
				c="" reasons="$reasons|every choice: it works on $need results, and $need is off"
			fi
		done
	fi
	if [ -n "$c" ] && [ "${WHERE[$c]}" = local ] && [ "${RAM[$c]}" -gt 0 ]; then
		left=$((left - RAM[c])) spent="$spent and the ${N[$c]} (${WHAT[$c]})"
	fi
	chosen+=("$c") why+=("$reasons")
done

show() {
	local j i first
	say ""
	say "This machine: $cpus CPUs, $(gb "$ram_mb") of memory free.${unsure:+ ($unsure)}"
	say "Answers: leave=$leave, accounts=${keys:-none}, pay=$pay."
	say ""
	for j in "${!features[@]}"; do
		i=${chosen[$j]}
		first=""
		for k in "${!F[@]}"; do [ "${F[$k]}" = "${features[$j]}" ] && { first=$k; break; }; done
		if [ -n "$i" ]; then
			say "$(printf '%-28s' "${N[$i]}") ${WHAT[$i]}"
			say "$(printf '%-28s' '') data: ${DATA[$i]}; costs: ${MONEY[$i]}; ${OPEN[$i]}; reached by ${REACHED[$i]}"
		else
			say "$(printf '%-28s' "${N[$first]}") off: ${OFF[$first]}"
		fi
		local IFS='|'
		for r in ${why[$j]}; do [ -z "$r" ] || say "$(printf '%-28s' '')   not chosen: $r"; done
		unset IFS
	done
}
show

# Custom: at a terminal, take each piece's choice in turn.
if [ "$tty" = 1 ]; then
	ask a $'\nUse these? [Y/c to choose each piece]: '
	case "${a:-y}" in
		[Cc]*)
			for j in "${!features[@]}"; do
				opts=()
				for i in "${!F[@]}"; do [ "${F[$i]}" = "${features[$j]}" ] && case "${SETUP[$i]}" in setup.sh | "setup.sh, if chosen") opts+=("$i") ;; esac; done
				[ "${REQ[${opts[0]:-0}]}" = 1 ] || opts+=("")
				[ "${#opts[@]}" -gt 1 ] || continue
				say "${N[${opts[0]}]}:"
				for k in "${!opts[@]}"; do
					i=${opts[$k]}
					if [ -n "$i" ]; then say "  $((k + 1))) ${WHAT[$i]} (${WHERE[$i]}; ${MONEY[$i]}; reached by ${REACHED[$i]})"; else say "  $((k + 1))) off"; fi
				done
				cur=1
				for k in "${!opts[@]}"; do [ "${opts[$k]}" = "${chosen[$j]}" ] && cur=$((k + 1)); done
				ask a "[$cur]: "
				a=${a:-$cur}
				case "$a" in *[!0-9]* | "") say "pick a number"; exit 2 ;; esac
				[ "$a" -ge 1 ] && [ "$a" -le "${#opts[@]}" ] || { say "pick 1 to ${#opts[@]}"; exit 2; }
				chosen[j]=${opts[a - 1]}
			done
			show
			;;
	esac
fi

choice() { # the chosen row's placement id for a piece, or off
	local j
	for j in "${!features[@]}"; do
		[ "${features[$j]}" = "$1" ] || continue
		if [ -n "${chosen[$j]}" ]; then echo "${P[${chosen[$j]}]}"; else echo off; fi
		return
	done
	echo off
}
for f in chat db files; do
	[ "$(choice $f)" != off ] || { say "Nothing setup.sh can write fits the $f piece with these answers. Nothing written."; exit 2; }
done

# The safety screen, as the config and the last lines will say it. Shieldstral chosen on fewer than 4 CPUs
# misses its 20 s deadline, and a turn whose screen misses it goes on unscreened (features.json, "safety").
case "$(choice safety)" in
	off) screen="unscreened, none chosen" ;;
	shieldstral) if [ "$cpus" -lt 4 ]; then screen="unscreened on $cpus CPUs: Shieldstral needs 4, so most turns miss its 20 s deadline and go on unscreened"; else screen="Shieldstral on this machine"; fi ;;
	*) screen="$(choice safety)" ;;
esac

# Does the provider refuse this key? Asks for its model list, which web needs to start, and sets code to the
# HTTP status. Only a 401 or 403 counts: a provider that can't be reached never stops an install. curl reads
# the key from its standard input, so it is never on a command line.
code=""
key_refused() {
	local line=${key//[$'\r\n']/}
	line=${line//\\/\\\\} line=${line//\"/\\\"}
	provider=${base_url#*://} provider=${provider%%/*} provider=${provider##*@}
	code=$(printf '%s' "${line:+header = \"Authorization: Bearer $line\"}" |
		curl -q -s -o /dev/null -w '%{http_code}' --max-time 10 -K - "${base_url%/}/models" 2>/dev/null) || code=000
	case "$code" in 401 | 403) return 0 ;; *) return 1 ;; esac
}

# --- Write .env -------------------------------------------------------------------------------------
profiles=() lines=()
add() { lines+=("$@"); }
case "$(choice chat)" in
	mistral) base_url=https://api.mistral.ai/v1 models=${ALPHA_MODELS:-mistral-large-2512,mistral-small-2603} ;;
	own-server)
		base_url=${ALPHA_BASE_URL:-}
		[ -n "$base_url" ] || ask base_url "Your model server's base URL, ending in /v1: "
		# The models to offer: asked on a terminal, since a server can list models it should not offer;
		# empty, or no terminal to ask on, offers every model its GET /models lists.
		models=${ALPHA_MODELS-}
		if [ -z "${ALPHA_MODELS+set}" ] && [ "$tty" = 1 ]; then
			ask models "Its model ids to offer, comma-separated (empty for every model it lists): "
		fi
		models=${models:-*}
		# A model from a server of your own gets the app's tool loop (the sandbox, long tasks, calculate) only
		# when the models file marks it, since a /models listing says nothing about tools. So with named ids,
		# ask, defaulting to yes; with every listed model there is no id to mark.
		tools=${ALPHA_MODELS_TOOLS:-}
		if [ "$models" != "*" ] && [ -z "$tools" ]; then
			tools=yes
			if [ "$tty" = 1 ]; then
				ask a "Do these models call tools (function calling)? [Y/n]: "
				case "${a:-y}" in [Yy]*) ;; *) tools=no ;; esac
			fi
		fi
		case "${tools:-no}" in yes | no) ;; *) say "ALPHA_MODELS_TOOLS is yes or no, not '$tools'"; exit 2 ;; esac
		;;
	local) base_url=http://llama:8080/v1 models=qwen2.5-1.5b-instruct ;;
esac
case "$base_url" in http://* | https://*) ;; *) say "the base URL must start with http:// or https://"; exit 2 ;; esac
# Side calls (a title, whether to search, a query's spelling) run on TASK_MODEL with a few dozen tokens. A
# reasoning model such as Mistral Large 4 can spend them all thinking and return nothing, so they go to the
# first Mistral Small the list names. ALPHA_TASK_MODEL picks another; with none, they run on the first model.
task=${ALPHA_TASK_MODEL:-}
if [ -z "$task" ] && [ "$models" != "*" ]; then
	IFS=, read -ra listed <<< "$models"
	for m in "${listed[@]}"; do case "$m" in *mistral-small*) task=$m; break ;; esac; done
fi
if [ "$(choice chat)" = local ]; then
	key="" profiles+=(local)
	add "LOCAL_MODEL_ALIAS=qwen2.5-1.5b-instruct"
	# A CPU model's first token can take longer than the 45 s a hosted one gets (compose.yaml says why).
	add "GENERATION_TIMEOUT_MS=150000"
	add "SILENCE_TIMEOUT_MS=150000"
else
	key=${ALPHA_API_KEY-}
	if [ -z "${ALPHA_API_KEY+set}" ]; then
		ask key "API key for $base_url (input hidden; empty for a keyless server): " secret
		while key_refused; do
			say "$provider refused that key ($code). Check you copied all of it, and that the account is active."
			ask again "API key (input hidden; Enter to keep that one): " secret
			[ -n "$again" ] || break
			key=$again
		done
	fi
	if [ -z "$code" ]; then key_refused || true; fi
fi

files_access=$(openssl rand -hex 16) files_secret=$(openssl rand -hex 32)
if [ "$(choice db)" = own-postgres ]; then
	db_url=${ALPHA_DATABASE_URL:-}
	[ -n "$db_url" ] || ask db_url "Your Postgres URL (postgres://user:password@host:5432/db): " secret
	add "BUNDLED_DB=0" "DATABASE_URL=$db_url"
fi
if [ "$(choice files)" = own-bucket ]; then
	s3_endpoint=${ALPHA_S3_ENDPOINT:-} s3_bucket=${ALPHA_S3_BUCKET:-} s3_region=${ALPHA_S3_REGION:-}
	files_access=${ALPHA_S3_ACCESS_KEY:-} files_secret=${ALPHA_S3_SECRET_KEY:-}
	[ -n "$s3_endpoint" ] || ask s3_endpoint "Your bucket's S3 endpoint (https://...): "
	[ -n "$s3_bucket" ] || ask s3_bucket "Its bucket name: "
	[ -n "$s3_region" ] || ask s3_region "Its region: "
	[ -n "$files_access" ] || ask files_access "Its access key id: "
	[ -n "$files_secret" ] || ask files_secret "Its secret key (input hidden): " secret
	add "CUSTODIAL_STORAGE_BACKEND=s3" "CUSTODIAL_S3_ENDPOINT=$s3_endpoint" "CUSTODIAL_S3_BUCKET=$s3_bucket" "CUSTODIAL_S3_REGION=$s3_region"
else
	add "CUSTODIAL_STORAGE_BACKEND=local"
fi
if [ "$(choice search)" = searxng ]; then profiles+=(search); add "SEARXNG_URL=http://searxng:8080"; fi
if [ "$(choice search)" = local-only ]; then add "SEARCH_LOCAL_ONLY=true"; fi
case "$(choice rerank)" in
	local)
		# The bundled reranker's batch, sized to the cores: on 4 cores it scores 1,000 characters in 0.44 to
		# 1.36 s, and a search waits at most RERANK_TIMEOUT_MS for it (../selfhost/README.md, "Web search").
		if [ "$cpus" -lt 4 ]; then docs=6 chars=300; else docs=12 chars=400; fi
		profiles+=(rerank)
		add "RERANK_MODEL=BAAI/bge-reranker-v2-m3" "RERANK_ENDPOINT_URL=http://rerank:8080" "RERANK_SCORES=logits" \
			"RERANK_MAX_DOCS=$docs" "RERANK_DOC_CHARS=$chars"
		;;
	hf)
		hf=${ALPHA_HF_TOKEN:-}
		[ -n "$hf" ] || ask hf "Hugging Face token (input hidden): " secret
		add "RERANK_MODEL=BAAI/bge-reranker-v2-m3" "RERANK_KIND=hf" "RERANK_HF_TOKEN=$hf"
		;;
esac
if [ "$(choice safety)" = shieldstral ]; then profiles+=(safety qwen3guard); add "GUARD_SHADOW_URL=http://shieldstral:8080" "QWEN3GUARD_URL=http://qwen3guard:8080"; [ "$ram_mb" -ge 8192 ] || add "SHIELDSTRAL_SLOTS=2" "SHIELDSTRAL_CTX=12288"; fi
if [ "$(choice rag)" = local ]; then
	# Document RAG on this machine: the embedder, and an editor's uploaded documents ground answers.
	profiles+=(rag)
	add "RAG_ENABLED=true" "RAG_ADMIN_ENABLED=true" \
		"RAG_EMBEDDING_MODEL=sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2" \
		"RAG_EMBEDDING_ENDPOINT_URL=http://embedder:8080"
	# The embedder's default image is amd64 only; an arm64 machine (an Apple Silicon Mac) gets its arm64 build.
	arch=$(docker info --format '{{.Architecture}}' 2>/dev/null || uname -m)
	case "$arch" in aarch64 | arm64)
		add "EMBEDDER_IMAGE=ghcr.io/huggingface/text-embeddings-inference:cpu-arm64-1.9@sha256:798cd7615e060a72ccbdf19aa0ada52289c6a0147490195bafaece6ce04d70f1"
		;;
	esac
fi
if [ "$(choice data)" = local ]; then
	# Answers from your own tables: Datasette serves the SQLite files in ./data read-only, and chat calls its
	# three read-only tools (README.md, "Answer from your own data").
	profiles+=(data)
	add "DATASETTE_MCP_URL=http://datasette:8001/-/mcp"
	mkdir -p data
fi
if [ "$(choice agent)" = docker ]; then
	# The code sandbox on this machine's Docker: sandboxes go through sockguard, which needs the socket's group.
	profiles+=(sandbox)
	sock_gid=$(stat -c %g /var/run/docker.sock 2>/dev/null || stat -f %g /var/run/docker.sock 2>/dev/null || echo 0)
	add "DOCKER_SOCK_GID=$sock_gid"
fi
case "$(choice uploads)" in
	screen)
		profiles+=(screen)
		add "CSAM_SCAN_PROVIDER=nsfwjs" "CSAM_SCAN_BASE_URL=http://image-screen:3333"
		;;
	hma)
		csam_url=${ALPHA_CSAM_SCAN_URL:-} csam_token=${ALPHA_CSAM_SCAN_TOKEN:-}
		[ -n "$csam_url" ] || ask csam_url "Your HMA's base URL (https://...): "
		case "$csam_url" in http://* | https://*) ;; *) say "the scanner's URL must start with http:// or https://"; exit 2 ;; esac
		[ -n "$csam_token" ] || [ "$tty" = 0 ] || ask csam_token "Its bearer token, empty if it needs none (input hidden): " secret
		add "CSAM_SCAN_PROVIDER=hma" "CSAM_SCAN_BASE_URL=$csam_url"
		[ -z "$csam_token" ] || add "CSAM_SCAN_TOKEN=$csam_token"
		;;
	unscanned) add "CSAM_SCAN=off" ;;
	*) add "MULTIMODAL_ENABLED=false" ;;
esac

umask 077
{
	echo "# Written by setup.sh on $(date -u +%Y-%m-%d) (leave=$leave, accounts=${keys:-none}, pay=$pay, uploads=$(choice uploads))."
	echo "# features.json says what each piece costs; README.md says what each line does."
	echo "# Safety screen: $screen."
	echo "BETTER_AUTH_SECRET=$(openssl rand -hex 32)"
	echo "CONTRIBUTION_IP_PEPPER=$(openssl rand -hex 32)"
	# The bundled databases' passwords, read by Postgres only when it creates an empty volume: a new
	# install gets its own, and an existing .env, which this script never overwrites, keeps the one it has.
	echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)"
	echo "MONEY_CAP_DB_PASSWORD=$(openssl rand -hex 24)"
	echo "FILES_ACCESS_KEY=$files_access"
	echo "FILES_SECRET_KEY=$files_secret"
	echo
	echo "OPENAI_BASE_URL=$base_url"
	echo "OPENAI_API_KEY=$key"
	echo "MODEL_ALLOWLIST=$models"
	[ -z "$task" ] || echo "TASK_MODEL=$task"
	echo "COMPOSE_PROFILES=$(IFS=,; echo "${profiles[*]:-}")"
	# Each piece's choice, so the admin page lists the same boxes this run offered, on or off.
	placed=() && for f in "${features[@]}"; do placed+=("$f=$(choice "$f")"); done
	echo "ALPHA_PLACEMENTS=$(IFS=,; echo "${placed[*]}")"
	[ "${#lines[@]}" = 0 ] || printf '%s\n' "${lines[@]}"
} >.env

# The models file that marks the named models tool-capable: the same endpoint, key and models as .env,
# which the app then reads from it instead (ALPHA_MODELS_FILE).
# It names the key's variable, never the key, and the app reads it as the image's own user, which is not
# yours, so it is world-readable where .env is not.
if [ "${tools:-no}" = yes ]; then
	mkdir -p config && chmod 755 config
	{
		printf '{\n\t"providers": [{ "name": "own", "api_base": "%s", "api_key_env": "OPENAI_API_KEY", "lists_models": true }],\n' "$base_url"
		printf '\t"model_list": [\n'
		IFS=, read -ra ids <<< "$models"
		for i in "${!ids[@]}"; do
			sep=,; [ "$i" -lt $((${#ids[@]} - 1)) ] || sep=
			printf '\t\t{ "model_name": "%s", "litellm_params": { "model": "%s", "provider": "own" }, "model_info": { "supports_function_calling": true } }%s\n' "${ids[$i]}" "${ids[$i]}" "$sep"
		done
		printf '\t],\n\t"roles": { "default_chat": "%s", "task": "%s", "picker": [' "${ids[0]}" "${task:-${ids[0]}}"
		for i in "${!ids[@]}"; do printf '%s"%s"' "$([ "$i" = 0 ] || echo ', ')" "${ids[$i]}"; done
		printf '] }\n}\n'
	} >config/models.json
	chmod 644 config/models.json
	echo "ALPHA_MODELS_FILE=/config/models.json" >>.env
fi

say ""
say "Wrote deploy/.env. Next: docker compose pull && docker compose up -d --wait"
say "Setup code for the first account: $(./first-sign-up-code.sh .env). The sign-in page asks for it when you create that account; ./first-sign-up-code.sh prints it again."
if [ -z "$task" ] && [ "$(choice chat)" != local ]; then
	say "Side calls (titles, whether to search) run on the chat model, since no Mistral Small is listed. If it reasons before answering, set TASK_MODEL in .env to a fast model MODEL_ALLOWLIST names."
fi
[ "${tools:-no}" != yes ] || say "Wrote deploy/config/models.json too, marking ${models//,/, } tool-capable, so each gets the tool loop."
case "$(choice uploads)" in
	off) say "Uploads are off (MULTIMODAL_ENABLED=false). To turn them on, decide how pictures are checked: features.json, \"uploads\"." ;;
	screen) say "Uploads are on, and each picture is checked on this machine by the explicit-image screen; an explicit one is refused, and so is any upload when the screen cannot answer. It holds no known-CSAM hash bank, so you still own detecting and reporting CSAM." ;;
	unscanned) say "Uploads are on with NO CSAM scan (CSAM_SCAN=off): each picture logs a line saying so, and you own detecting and reporting CSAM." ;;
	hma) say "Uploads are on, and each picture is checked by your HMA; an upload is refused when it cannot answer." ;;
esac
if [ "$(choice agent)" = docker ]; then
	say "The code sandbox is on: the first up builds the sandbox image from ../sandbox, which takes several minutes."
	say "  ../selfhost/README.md, \"Code sandbox\", says what the sandbox does and does not isolate."
	say "  Long tasks are on: chat can hand a task too long for one answer to the worker, which runs it after the person confirms."
else
	say "Long tasks are off, and chat can't run code or read or write files: the code sandbox was not chosen."
	say "  To turn them on, run setup.sh again with ALPHA_PICK=agent=docker, or c at the prompt (../selfhost/README.md, \"Code sandbox\")."
fi
case "$screen" in
	"unscreened, none chosen") say "No safety screen: turns go unscreened, and the boot log says SELF-HOST, NO SCREEN." ;;
	unscreened*)
		say "Warning: the safety screen is $screen."
		say "  The boot log says SELF-HOST, SCREEN TOO SLOW. To screen every turn, run it on a server with 4 CPUs"
		say "  or a GPU you run and set GUARD_SHADOW_URL (deploy/README.md)."
		;;
esac
[ "$(choice data)" != local ] || say "Your own data is on: put a CSV or SQLite file in deploy/data, as README.md, \"Answer from your own data\", shows, and chat answers signed-in people's questions about it from its rows."
[ "$(choice search)" != local-only ] || say "Search stays on this machine (SEARCH_LOCAL_ONLY=true): no public engine or built-in source is asked, so a searched turn finds no web results unless you add a local Wikipedia archive (KIWIX_URL)."
case "$code" in 401 | 403)
	say ""
	say "Warning: $provider refused the API key ($code), so Alpha won't start with it."
	say "  Put a working key in deploy/.env as OPENAI_API_KEY before docker compose up."
	;;
esac
