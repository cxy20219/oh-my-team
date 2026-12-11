# OpenCode build / general 原始定义与默认提示词

来源：`OpenCode.app` 内置 CLI `2.5.1-arm64/opencode-cli` 的字符串提取（2026-12-11）。
build 和 general 都没有单独设置 `system`，而是使用 OpenCode 默认 harness 提示词：
primary agent（build）使用长版，subagent（general）使用短版。工具说明由运行时以
`${OPENCODE_TOOL_GUIDANCE}` 注入。

## build

```json
{
  "id": "build",
  "name": "Build",
  "description": "The default agent. Executes tools based on configured permissions.",
  "mode": "primary",
  "hidden": false,
  "system": null,
  "permissions": [
    { "action": "*", "resource": "*", "effect": "allow" },
    { "action": "read", "resource": "*.env", "effect": "ask" },
    { "action": "read", "resource": "*.env.*", "effect": "ask" },
    { "action": "read", "resource": "*.env.example", "effect": "allow" },
    { "action": "question", "resource": "*", "effect": "allow" },
    { "action": "browser", "resource": "*", "effect": "deny" },
    { "action": "skill", "resource": "browser", "effect": "deny" }
  ]
}
```

### 默认 primary 提示词

`````text
d*d-d=d,d
imiZiwi`iTiui0i
iJihiki^iSiyi
i]ici[iGkrk
nNqYqiqdqIqgq\qlqfqLqeq^qFqhqVq:rRr7sEs?s>sotZtUt_t^tAt?tYt[t\tvuxu
v[wkwfw^wcwywjwlw\wewhwbw
X%Y"Y$YjYiY
][^c^U^W^T^
_Ga?aKawabaca_aZaXaua*b
dxd_dzdQdgd4dmd{dre
iIkLk3l3o
n)o>o o,o
o1o8o2o#o
rDsPsdtctjtptmt
S.V;V9V2V?V4V)VSVNVWVtV6V/V0V
_vagana]aUa
a|apaka~a
a.bidodyd
omo[oxono
v$v&v!v"v
x?z<z@z=z7z;z
RYVkVyViVdVxVjVhVeVqVoVlVbVvV
f=j8j:jYjkjXj9jDjbjajKjGj5j_jHjYkwk
yMzNzFzLzKz
X0[*[$[z[7\h\
q5rFrpsrs
|.~>~F~7~2~C~+~=~1~E~A~4~9~H~5~?~/~D
|T~U~^~Z~a~R~Y~H
ykziz>|?|8|=|7|@|k~m~y~i~j~
tbvev&y*y,y+y
X,e^pqvrv
kcpl|n|;
r|`$a$b$c$d$e$f$g$h$i$t$u$v$w$x$y$z${$|$}$p!q!r!s!t!u!v!w!x!y!6N?N
='A0B0C0D0E0F0G0H0I0J0K0L0M0N0O0P0Q0R0S0T0U0V0W0X0Y0Z0[0\0]0^0_0`0a0b0c0d0e0f0g0h0i0j0k0l0m0n0o0p0q0r0s0t0u0v0w0x0y0z0{0|0}0~0
l6lCl?l;l
V.W*W4W<Y
\%\|\z\{\~\
_\b^bdbabfbbbYb`bZbeb
e>g9g8g;g:g?g<g3g
lFlRl\lOlJlTlKlLlqp^r
VO;ObOIOSOdO>OgORO_OAOXO-O3O?OaO
S0T7T*TTTET
T=TOTAT(T$TGT
VAWEWLWIWKWRW
bqb{bzbpb
bwb}brbtb7e
`````

## general

```json
{
  "id": "general",
  "name": "General",
  "description": "General-purpose agent for researching complex questions and executing multi-step tasks. Use this agent to execute multiple units of work in parallel.",
  "mode": "subagent",
  "hidden": false,
  "system": null,
  "permissions": [
    { "action": "*", "resource": "*", "effect": "allow" },
    { "action": "read", "resource": "*.env", "effect": "ask" },
    { "action": "read", "resource": "*.env.*", "effect": "ask" },
    { "action": "read", "resource": "*.env.example", "effect": "allow" },
    { "action": "question", "resource": "*", "effect": "deny" },
    { "action": "subagent", "resource": "*", "effect": "deny" },
    { "action": "browser", "resource": "*", "effect": "deny" },
    { "action": "skill", "resource": "browser", "effect": "deny" }
  ]
}
```

### 默认 subagent 提示词

`````text
napi_create_object
napi_define_properties
napi_create_reference
4bda9e7e-4913-4dbc-95de-891cbf66598e-errorVal
Error::ThrowAsJavaScriptException
napi_throw
HandleScope::~HandleScope
napi_close_handle_scope
../src/binding.cc
basic_string
Expected a string
Expected an object
EscapableHandleScope::~EscapableHandleScope
`````
