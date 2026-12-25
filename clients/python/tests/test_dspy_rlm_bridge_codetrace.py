from __future__ import annotations

import pytest

from agent_eval_rpc import dspy_rlm_bridge

VALID_BLOCK = {
    "first_step": 2,
    "last_step": 3,
    "consequence_step": 4,
    "escape_status": "unescaped",
    "severity": "high",
    "claim": "Steps 2-3 corrupt the configuration the loader depends on.",
    "confidence": 0.9,
    "rationale": "Step 4's test run fails on the missing configuration.",
}


def test_incorrect_block_model_enforces_cross_field_rules() -> None:
    with pytest.raises(Exception, match="precedes first_step"):
        dspy_rlm_bridge.IncorrectBlock.model_validate({**VALID_BLOCK, "last_step": 1})
    with pytest.raises(Exception, match="consequence_step 1 precedes"):
        dspy_rlm_bridge.IncorrectBlock.model_validate({**VALID_BLOCK, "consequence_step": 1})
    with pytest.raises(Exception, match="spans 13 steps"):
        dspy_rlm_bridge.IncorrectBlock.model_validate(
            {**VALID_BLOCK, "first_step": 1, "last_step": 13, "consequence_step": 13}
        )
