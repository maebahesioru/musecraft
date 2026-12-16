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

WebMap: https://mc.hikamers.app/map/ （BlueMap通常表示。オーバーワールド/ネザー/エンド・live-player-markers有効、洞窟除去はBlueMap既定値、Paper anti-xray有効のまま）。gatewayが `/map/*` をBlueMap :8100 へプロキシする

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
- `plugin/` … MusecraftGuard（観戦ロック・なりすまし防止・コマンド許可リストのみ。
  ゲーム要素は全部既製プラグイン）
- `scripts/fetch-plugins.sh` … 既製プラグインjar取得（版数・sha256固定）
- `scripts/configure-plugins.py` … プラグイン設定適用（`server/plugin-configs/`）

## プラグイン構成（既製プラグイン、Purpur 26.4 / Java 25で検証済み）

| 要素 | プラグイン | 主なコマンド |
|---|---|---|
| SMP・経済MSC | EssentialsX + EssentialsChat/Spawn + VaultUnlocked | `/balance` `/pay` `/sell` `/kit` `/home` `/tpa` |
| ショップ | EconomyShopGUI + QuickShop-Hikari | `/shop`（GUI）`/qs`（チェスト店） |
| 銃 | QualityArmory + NBTAPI（70種） | `/guns`（= `/qa shop`） |
| 町・国家・戦争 | Towny + SiegeWar + FlagWar | `/town new`→`/confirm` `/nation new` `/sw` |
| PvP | CombatLog + Towny PvP + WorldGuardスポーン保護 | 戦闘中ログアウト=死亡 |
| 釣り | EvenMoreFish | `/emf` |
| 鉄道 | atrain（駅・運賃・路線GUI） | `/train` |
| 職業・スキル | Jobs Reborn + CMILib / AuraSkills | `/jobs join miner` `/skills` |
| 必須・便利 | LuckPerms / PlaceholderAPI / SkinsRestorer / GravesX / WorldEdit+WorldGuard / DeluxeMenus / FancyHolograms / ViaVersion系 / BlueMap | |

26.4未対応で不採用: WeaponMechanics（26.1まで）、TrainCarts（有効化エラー）、
CoreProtect（26.4非対応で自己停止）、DecentHolograms、TAB（26.3まで）。対応したら再評価する。
- `scripts/deploy-mainpc.sh` … メインPCへ配置（systemd user services）
- データ（トークンハッシュ・ボットパスワード・ワールド）はリポジトリ外。秘密はコミットしない。

無料・非営利、公式ブランド不使用。MinecraftはMojang/Microsoftの商標で、本プロジェクトは非公式。
