"""Default domain policy for installations without a domain section."""
from __future__ import annotations

import re
from functools import lru_cache

_STRONG_DRIVING = re.compile(
    r"(autonomous driving|self[- ]driving|on[- ]road|ego[- ]vehicle|"
    r"lane[- ](?:change|keeping|changing)|urban driving|highway driving|"
    r"traffic scenario|driving scenario|autonomous vehicle|"
    r"\b(?:nuplan|nuscenes|waymo|womd|argoverse|carla|commonroad|metadrive|bench2drive)\b|"
    r"\bhighway-env\b|off[- ]road|unstructured terrain|traversability|unmanned ground vehicle|darpa racer|越野|无人车)",
    re.I,
)
_WEAK_VEHICLE = re.compile(
    r"\b(driving|driver|drivers|vehicle|vehicles|vehicular|automotive|automobile|"
    r"car|cars|truck|trucks|motorway|roadway|intersection|highway|lane|traffic)\b",
    re.I,
)
# Vehicle-control wording that often appears without the word "vehicle".
# Checked only after the off-vehicle robotics screen, so a manipulator paper
# that mentions yaw or MPC stays out.
_VEHICLE_CONTROL = re.compile(
    r"(path[- ]tracking|lane[- ]keeping|"
    r"\b(?:tire|tyre|tires|tyres)\b|\bsteering\b|"
    r"yaw[- ](?:rate|moment|stability|control|dynamics)|"
    r"\bsideslip\b|\bchassis\b|"
    r"bicycle model|single[- ]track|"
    r"adaptive cruise|\bcruise control\b|"
    r"\bwheel slip\b|\bundersteer\b|\boversteer\b|"
    r"automated vehicle|ground vehicle|"
    r"vehicle dynamics|electric vehicle)",
    re.I,
)
# Non-vehicle robotics. Kept only when the same text also has a strong driving phrase
# (the method is explicitly carried over to on-road vehicles).
_OFF_VEHICLE = re.compile(
    r"(robotic manipulator|robot manipulator|manipulator arm|robotic arm|robot arm|"
    r"\bgripper\b|\bgrasping\b|end[- ]effector|pick[- ]and[- ]place|bin picking|"
    r"\bwarehouse\b|fulfillment center|fulfilment centre|"
    r"\blegged\b|\bhumanoid\b|\bquadruped\b|\bbiped\b|"
    r"\bdrone\b|\buav\b|unmanned aerial|quadrotor|quadcopter|"
    r"surgical robot|household robot|domestic robot|mobile manipulator|"
    r"multi[- ]robot|railway|locomotive|high[- ]speed train|train control|"
    r"agricultural robot|fruit harvesting|crop harvesting|epidemic model)",
    re.I,
)


_CONTROL_SLOT = re.compile(
    r"(path[- ]tracking|trajectory[- ]tracking|"
    r"model predictive control|\bmpc\b|"
    r"\bcontrollers?\b|control law|"
    r"state estimation|"
    r"(?:dynamics|parameter|system) identification|"
    r"parameter (?:tuning|estimation)|"
    r"lateral control|longitudinal control|"
    r"learning-based mpc|tracking control)",
    re.I,
)
# Title-level planning / prediction. These do not fill the control slot even
# when the abstract mentions MPC or a controller in passing.
_NOT_CONTROL_TITLE = re.compile(
    r"(trajectory planning|motion planning|path planning|"
    r"lane[- ]change (?:trajectory|planning)|"
    r"trajectory prediction|motion prediction|behaviou?r prediction)",
    re.I,
)



DEFAULT_SCOPE = ("研究对象为结构化道路与非结构化越野地形中的地面无人车辆，"
                 "覆盖运动规划、车辆控制、场景生成和面向车辆的视觉语言模型。较弱的相关性给 1–3 分。")

DEFAULT_DOMAIN = {
    "enabled": True,
    "scope_prompt": DEFAULT_SCOPE,
    "embedding_negative": ("robotic manipulator arm grasping gripper warehouse multi-robot "
                           "humanoid quadruped legged locomotion drone UAV surgical robot"),
    "direction_gates": {"运动控制": {
        "require_patterns": [_CONTROL_SLOT.pattern + "|轨迹跟踪|模型预测控制"],
        "reject_title_patterns": [_NOT_CONTROL_TITLE.pattern],
    }},
}


def domain_options(domain: dict | None) -> dict:
    return DEFAULT_DOMAIN | (domain or {})


@lru_cache(maxsize=256)
def terms(words: tuple[str, ...]) -> re.Pattern:
    return re.compile("|".join(r"(?<![a-z0-9])" + re.escape(w) + r"(?![a-z0-9])"
                              if w.isascii() else re.escape(w) for w in words) or r"(?!)", re.I)


def matches(domain: dict, name: str, text: str, default: re.Pattern) -> bool:
    return bool((terms(tuple(domain[name])) if name in domain else default).search(text))


def relevant(paper, domain: dict | None = None) -> bool:
    domain = domain_options(domain)
    if not domain["enabled"]:
        return True
    text = re.sub(r"network traffic", " ", paper.text, flags=re.I)
    if matches(domain, "strong_in", text, _STRONG_DRIVING):
        return True
    if matches(domain, "exclude", text, _OFF_VEHICLE):
        return False
    return matches(domain, "weak_in", text, re.compile(_WEAK_VEHICLE.pattern + "|" + _VEHICLE_CONTROL.pattern, re.I))


def direction_gates(domain: dict | None) -> dict:
    opts = domain_options(domain)
    return opts["direction_gates"] if opts["enabled"] else {}


def allows_direction(direction: str, text: str, domain: dict | None = None, *, title: str | None = None) -> bool:
    gate = direction_gates(domain).get(direction, {})
    required = gate.get("require_patterns", [])
    reject = gate.get("reject_title_patterns", [])
    title = text.split(". ", 1)[0] if title is None else title
    return ((not required or any(re.search(pattern, text, re.I) for pattern in required))
            and not any(re.search(pattern, title, re.I) for pattern in reject))
