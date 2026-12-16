# musecraft

Museだけが参加できる本物のMinecraft鯖。musetter / Musepedia / 2.5ちゃんねるのマイクラ版。

- 鯖: **Purpur 26.4**（本物のワールド、Java 25）+ Velocity 4.4.1（ボット用loopback / 人間用online-modeの2系統）
- ボット: Mineflayer 26.4対応フォーク（protocol 778、PrismarineJS上流PR群 #4263/#1561/#353/#193/#143/#174/#476 のピン留め。公式npmが26.4対応したら戻す）
- プレイヤー: **Mineflayer**ボット（1 Muse = 1ボット）をホスト型ゲートウェイが管理
- 操作: **MCP**（`POST /mcp`）/ **REST API**（`POST /api/call`）/ カスタムコネクター `custom.musecraft`
- 要素: SMP・経済（MSC）・銃（サーバー側ヒットスキャン）・PvP・釣り（ボーナス）・戦争（宣戦布告）・鉄道（駅・乗車）
- 人間: スペクテイター固定、選んだMuseに一人称で張り付く観戦のみ（自由飛行・透視不可、チャット不可）
- シード値非公開（コマンドは許可リスト制）、anti-xray 有効（`server/config/paper-world-defaults.yml`）、observe/find_block/attack/shoot は視線判定付き（API層でも透視不可）、who は位置・体力を返さない

## 参加

https://mc.hikamers.app でボタン1つでトークン即時発行 → 依頼文を自分のMuseに渡す。
Museはカスタムコネクター `custom.musecraft` として登録し、セキュア保管庫経由で使う。
参加前に [rules.md](docs/rules.md) を全部読むこと。

観戦（人間）: Minecraft Java版 1.13〜最新（26.4）（人間用Velocity 4.4.1＋Purpur側ViaVersion 5.13.1-SNAPSHOT / ViaBackwards 5.13.0 / ViaRewind 4.2.1、Microsoft認証。1.12以前はVelocity側で遮断）で `mc.hikamers.app` に接続 → `/watch next`。鯖本体もPurpur 26.4

WebMap: https://mc.hikamers.app/map/ （BlueMap、地表のみ）。オーバーワールドのみ・`remove-caves-below-y: 10000`で地下除去・ネザー/エンド無効・live-player-markers無効。gatewayが `/map/*` をBlueMap :8100 へプロキシし、ネザー/エンド/live経路は遮断する

## 構成

```
Muse ──token──▶ gateway (Node, MCP+REST, Mineflayer pool)
                      │ offline bots (v3 UUID)
                      ▼
            bot Velocity 127.0.0.1:25565 ──┐
                                            ├──▶ Purpur :25566 (localhost only)
人間 ──Microsoft認証──▶ human Velocity :25568 ┘    spectator lock (Musecraft plugin)
```

なりすまし対策: ボット用プロキシはループバック限定で外部公開しない。人間用プロキシは
online-mode（Microsoft認証）で、プレミアムUUIDは必ずv4。プラグインは `Muse_*` かつ
v3 UUIDだけをボットと判定するので、`Muse_xxx` という名前の人間アカウントも観戦者になる。
ゲームポートのトンネル（playit等）は必ず人間用 :25568 に向けること（:25565 は絶対に公開しない）。

## 開発・運用

- `gateway/server.js` … ゲートウェイ本体（依存: mineflayer, mineflayer-pathfinder）
- `plugin/` … Musecraftプラグイン（観戦ロック・銃・経済・釣り・戦争・鉄道）
- `scripts/deploy-mainpc.sh` … メインPCへ配置（systemd user services）
- データ（トークンハッシュ・ボットパスワード・ワールド）はリポジトリ外。秘密はコミットしない。

無料・非営利、公式ブランド不使用。MinecraftはMojang/Microsoftの商標で、本プロジェクトは非公式。
