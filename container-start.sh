#!/bin/bash
# Llama Manager — llama.cpp multi-model router process launcher.
# Copyright (c) Llama Manager project. Use of this file is governed by the
# LICENSE file in the repository root.
#
# This script runs inside the ROCm Distrobox, applies gfx1151 unified-memory
# settings, prepares model and slot-cache directories, and execs llama-server
# with a literal argv so configurable paths cannot be split or glob-expanded.
# It is also the ONE place a GPU device selection can land: there is no argv
# building in JavaScript anywhere, so the manager's GPU pin arrives as the
# LLAMA_GPU_PCI / LLAMA_GPU_UUID environment variables and is translated here
# into the vendor's own non-positional device selector.

set -euo pipefail

##
# Llama.cpp Multi-Model Router Mode
# Models are stored in ~/models
##

: "${PORT:=8080}"
: "${MODELS_DIR:=$HOME/models}"
: "${MODELS_MAX:=2}"
: "${CONTEXT:=8192}"
: "${NO_WARMUP:=}"
: "${FLASH_ATTN:=}"
: "${GPU_LAYERS:=99}"
# How the router loads model weights. This MUST stay overridable, because the router
# merges its own CLI args on top of every per-model preset section, so any load-mode
# flag set here silently overrides what an individual model asked for.
#   none      -> --load-mode none (no mmap). The long-standing default; engines >= b13057
#                removed --no-mmap, and b10752 already accepts --load-mode.
#   per-model -> emit NO global flag, letting each [model] section in --models-preset
#                decide. Models without a section fall back to llama.cpp's own default
#                (auto: mmap unless a device cannot). Required by duo mode, whose
#                Qwen3.8-Flash-Next planner keeps its 51GB n-gram table on disk via
#                --lazy-mode, and --lazy-mode does nothing without mmap.
#   mmap|auto|mlock|mmap+mlock|dio -> passed straight through as --load-mode.
: "${LOAD_MODE:=none}"
# Where the router (and the per-model children it spawns) persist slot KV caches.
# The manager (api/server.js) saves/restores conversation contexts here so a model
# reload doesn't force a cold re-prefill. distrobox shares $HOME, so this same path
# is visible to the manager on the host. Empty disables slot persistence.
: "${SLOT_SAVE_PATH:=$HOME/.cache/llama-slots}"
# How closely a request's prompt must match a slot's cached prompt before the
# router will REUSE that slot's KV cache. llama.cpp defaults this to 0.10, which
# means a request can be served from a slot it shares only a tenth of a prefix
# with -- and the continuation it generates then belongs to the OTHER prompt.
#
# Measured on this box 2026-09-22 while debugging the podcast pipeline: the
# server logged
#   selected slot by LCP similarity, f_sim_best = 0.450 (> 0.100 thold), f_keep = 0.036
# and a prompt whose text contained the substring "session:" ZERO times came back
# as {"assignments":[{"id":"session:01a0b18a-b072-70d0-adc3-5c07197addbc",...}]}.
# A second oversized prompt came back describing TypeScript, which likewise
# appeared nowhere in it. Stage prompts that share a long instruction preamble --
# which every agent pipeline here writes -- are exactly the shape that collides.
#
# 0 disables similarity-based slot selection (llama.cpp's own documented "off"),
# leaving ordinary longest-common-prefix reuse WITHIN a slot intact. Overridable
# for anyone who wants the old behaviour back.
: "${SLOT_PROMPT_SIMILARITY:=0}"

# AMD GPU settings
export HSA_OVERRIDE_GFX_VERSION=11.5.1
export ROCM_LLVM_PRE_VEGA=1

# Strix Halo / unified-memory GPU: tell the HIP backend it can place buffers
# in GTT (system RAM) instead of the tiny BIOS-reserved VRAM partition.
# Without this, llama.cpp tries to fit the whole model in VRAM (~1GB on Strix
# Halo by default) and silently falls back to CPU for any model that doesn't fit.
#
# GGML_CUDA_ENABLE_UNIFIED_MEMORY was also set here, on the assumption that it
# was merely the older name for the same setting. On b10752 that is FALSE, and
# the two are not interchangeable: with it set, any sufficiently large model
# fails to load outright. Measured on drakemore with the 82GB
# Qwen3.8-Flash-Next planner, same binary and args, only the environment varying:
#   GGML_HIP_UMA=1 alone                     -> loads and serves
#   GGML_CUDA_ENABLE_UNIFIED_MEMORY=1 alone  -> "failed to load", instantly,
#                                               without the child even allocating
#   both together                            -> fails
# The failure is immediate and memory never moves, so it is a rejected fit
# calculation rather than an exhausted allocation. Only the HIP-native name is
# set now. Do not reinstate the CUDA one as a compatibility alias without
# re-measuring against a large model — a small model hides this completely.
export GGML_HIP_UMA=1

export IP_ADDRESS=$(ip addr show | grep "inet " | grep -v 127.0.0.1 | awk 'NR==1 {print $2}' | cut -d'/' -f1)

# Set llama.cpp cache directory to MODELS_DIR so HF downloads go there
export LLAMA_CACHE="$MODELS_DIR"

# Ensure models directory exists
mkdir -p "$MODELS_DIR"

# Ensure the slot-save directory exists (router writes KV dumps here)
[ -n "$SLOT_SAVE_PATH" ] && mkdir -p "$SLOT_SAVE_PATH"

##
# Log the config
##
echo "=== Llama Server (Multi-Model Router Mode) ==="
echo
echo "IP_ADDRESS=$IP_ADDRESS"
echo "PORT=$PORT"
echo "MODELS_DIR=$MODELS_DIR"
echo "MODELS_MAX=$MODELS_MAX"
echo "CONTEXT=$CONTEXT"
echo "GPU_LAYERS=$GPU_LAYERS"
[ -n "$NO_WARMUP" ] && echo "NO_WARMUP=enabled"
[ -n "$FLASH_ATTN" ] && echo "FLASH_ATTN=enabled"
[ -n "$SLOT_SAVE_PATH" ] && echo "SLOT_SAVE_PATH=$SLOT_SAVE_PATH"
[ -n "$SLOT_PROMPT_SIMILARITY" ] && echo "SLOT_PROMPT_SIMILARITY=$SLOT_PROMPT_SIMILARITY"
echo
echo "Available models:"
find "$MODELS_DIR" -name "*.gguf" -type f 2>/dev/null | head -20 || echo "  (none yet)"
echo
echo "Starting server in router mode..."
echo

##
# Start the Server in Router Mode
##

# Build command with optional flags.
# Use the FULL PATH to the managed binary, not a bare `llama-server`. The container's
# non-login PATH resolves bare `llama-server` to a stale /usr/local/bin/llama-server,
# which (with the freshly rebuilt shared libs in ~/llama.cpp/build/bin) is an
# ABI mismatch and makes every model fail to load. The router also spawns its
# per-model child servers using this same binary, so it must be the current build.
LLAMA_SERVER_BIN="${LLAMA_SERVER_BIN:-$HOME/.local/bin/llama-server}"
CMD=(
    "$LLAMA_SERVER_BIN"
    --models-dir "$MODELS_DIR"
    --models-max "$MODELS_MAX"
    -ngl "$GPU_LAYERS"
    --jinja
    --host 0.0.0.0
    --port "$PORT"
)
# Optional discrete-GPU accelerator. The manager decides whether duo may use the card
# (api/duo-accelerator.js: no NVIDIA card, accelerator switched off, or the pods agent
# holding it all mean "no") and passes an endpoint only when it may. Empty on every
# AMD-only box, so no --rpc flag reaches the router there at all.
[ -n "${LLAMA_RPC_ENDPOINT:-}" ] && CMD+=(--rpc "$LLAMA_RPC_ENDPOINT")

# Optional GPU pin. The manager reserves a named GPU pool (api/gpu-pools.js) and passes
# the bound card's handle here; unset, nothing below fires and the engine gets the
# machine's default device exactly as it always has on a one-GPU box.
#
# Both handles are NON-POSITIONAL by design. A DRM index (card0/card1) and a backend
# index (ROCm0/CUDA0) both reorder when an OCuLink card is attached, which is the fault
# the whole reservation mechanism exists to survive, so neither is ever used:
#   LLAMA_GPU_PCI  -- the card's PCI address, e.g. 0000:c5:00.0. CUDA_VISIBLE_DEVICES
#                     accepts a PCI bus id directly, so an NVIDIA card is bound by slot.
#   LLAMA_GPU_UUID -- amdgpu's sysfs unique_id. ROCR_VISIBLE_DEVICES accepts GPU-<uuid>,
#                     which is the only stable non-positional selector ROCm offers, and
#                     it survives the card being re-plugged into another slot.
[ -n "${LLAMA_GPU_PCI:-}" ] && export CUDA_VISIBLE_DEVICES="$LLAMA_GPU_PCI"
[ -n "${LLAMA_GPU_UUID:-}" ] && export ROCR_VISIBLE_DEVICES="GPU-$LLAMA_GPU_UUID"

# Load mode. "per-model" deliberately emits nothing so that a [model] section in
# --models-preset can choose its own; anything else is applied to every child.
case "$LOAD_MODE" in
    per-model) ;;
    *)         CMD+=(--load-mode "$LOAD_MODE") ;;
esac
[ -n "$NO_WARMUP" ] && CMD+=(--no-warmup)
[ -n "$FLASH_ATTN" ] && CMD+=(--flash-attn on)
# --slot-save-path is propagated by the router to every per-model child server,
# enabling POST /slots/{id}?action=save|restore for conversation KV persistence.
[ -n "$SLOT_SAVE_PATH" ] && CMD+=(--slot-save-path "$SLOT_SAVE_PATH")
# Propagated by the router to every per-model child, same as --slot-save-path.
[ -n "$SLOT_PROMPT_SIMILARITY" ] && CMD+=(--slot-prompt-similarity "$SLOT_PROMPT_SIMILARITY")
# Per-model overrides the router cannot auto-detect (e.g. the gemma-4 MTP draft
# model). The manager writes this INI; each [model] section merges onto the
# router's auto-generated preset (--model/--mmproj/--ctx-size preserved).
USE_PRESET=0
if [ -n "${MODELS_PRESET:-}" ] && [ -f "$MODELS_PRESET" ]; then
    USE_PRESET=1
    CMD+=(--models-preset "$MODELS_PRESET")
fi

# Context size. The router merges its OWN CLI args LAST over every model preset, so
# --ctx-size here silently overwrites any per-model ctx-size and makes a
# bounded-context route (e.g. podcast-qwen3.8-16k) impossible to express. In
# "preset" mode the manager writes the default into the preset's global [*] section
# instead, where a per-model section can override it.
#
# The fallback is deliberate and load-bearing: if the preset is missing or
# unreadable the router would otherwise get no context at all and drop to
# llama.cpp's default rather than $CONTEXT, which is a silent and serious
# regression. So the flag is only dropped when a preset is genuinely in use.
if [ "${CONTEXT_MODE:-cli}" = "preset" ] && [ "$USE_PRESET" = "1" ]; then
    :
else
    CMD+=(--ctx-size "$CONTEXT")
fi

# A custom-built llama-server links against shared libs (libllama, libmtmd,
# libggml-*) that live BESIDE it, and its RUNPATH records the build directory of
# the machine that compiled it — a path that need not exist on the machine that
# RUNS it. DT_RUNPATH is searched after LD_LIBRARY_PATH, so pointing that at the
# binary's own directory makes a relocated build self-contained without patching
# the ELF. Guarded on libllama.so so the toolbox's self-contained
# /usr/local/bin/llama-server is left exactly as it was.
LLAMA_BIN_DIR=$(dirname "$LLAMA_SERVER_BIN")
if [ -e "$LLAMA_BIN_DIR/libllama.so" ]; then
    export LD_LIBRARY_PATH="$LLAMA_BIN_DIR${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
    echo "Using bundled engine libs from $LLAMA_BIN_DIR"
fi

printf 'Command:'
printf ' %q' "${CMD[@]}"
printf '\n'
exec "${CMD[@]}"
