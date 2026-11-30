#!/bin/sh
# Schreibt stdin und die BACKE_LOOP_*-Variablen nach $1; endet mit dem Code $2 (Default 0).
out="$1"
{
  cat
  echo "--"
  echo "EVENT=${BACKE_LOOP_EVENT-<unset>}"
  echo "ISSUE=${BACKE_LOOP_ISSUE-<unset>}"
  echo "ORDER=${BACKE_LOOP_ORDER-<unset>}"
  echo "PHASE=${BACKE_LOOP_PHASE-<unset>}"
} > "$out"
exit "${2:-0}"
