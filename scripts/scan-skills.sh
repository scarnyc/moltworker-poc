#!/bin/bash
set -euo pipefail

# ---------------------------------------------------------------------------
# scan-skills.sh — Scan skill files for security issues using cisco-ai-skill-scanner
# Prerequisite: pip install cisco-ai-skill-scanner (Python 3.10+)
# ---------------------------------------------------------------------------

SKILLS_DIR="${1:-skills}"

if ! command -v skill-scanner &>/dev/null; then
    echo "WARNING: skill-scanner not installed. Install with: pip install cisco-ai-skill-scanner"
    echo "Skipping skill security scan."
    exit 0
fi

echo "Scanning skills in $SKILLS_DIR for security issues..."

failed=0
for skill_dir in "$SKILLS_DIR"/*/; do
    skill_name=$(basename "$skill_dir")
    echo -n "  Scanning $skill_name... "

    if skill-scanner scan "$skill_dir" --policy strict --fail-on-severity high --format summary 2>/dev/null; then
        echo "PASS"
    else
        echo "FAIL"
        ((failed++))
    fi
done

if [[ $failed -gt 0 ]]; then
    echo ""
    echo "ERROR: $failed skill(s) failed security scan"
    exit 1
fi

echo ""
echo "All skills passed security scan"
