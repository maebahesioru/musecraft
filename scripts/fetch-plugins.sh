#!/bin/bash
# Download pinned established-plugin jars into server/plugins.
# Jars are not committed (size/licence); versions + sha256 are pinned here.
# Tested on Purpur 26.4 (Java 25). WeaponMechanics/TrainCarts/CoreProtect do
# not run on 26.4 yet; QualityArmory + atrain cover guns/railway meanwhile.
set -euo pipefail
cd "$(dirname "$0")/../server"; mkdir -p plugins; cd plugins
curl -sL --fail -o AuraSkills-2.4.1.jar "https://cdn.modrinth.com/data/uDdZAVls/versions/hALUURBn/AuraSkills-2.4.1.jar"
echo "8d6d62ffd2927a0a602f028d5b0ad093d572492807c892bca746fa6f04ca9a41  AuraSkills-2.4.1.jar" | sha256sum -c -
curl -sL --fail -o CMILib1.6.1.5.jar "https://www.zrips.net/CMILib/CMILib1.6.1.5.jar"
echo "968e04de4db843f58f612aa0b33718cf5b9fd3969b87a744ef562a99d18dd1a0  CMILib1.6.1.5.jar" | sha256sum -c -
curl -sL --fail -o CombatLog-1.21.jar "https://cdn.modrinth.com/data/LI8sodAD/versions/VLpv696V/CombatLog-1.21-paper-1.21.4-final.jar"
echo "485ef5d56b9e2b908c1cdd4b9702b6a6258e1f0ae81be818f98d7777f6a5c13d  CombatLog-1.21.jar" | sha256sum -c -
curl -sL --fail -o DeluxeMenus-1.14.1-Release.jar "https://cdn.modrinth.com/data/kKZkPgJ7/versions/PNKQ6RMs/DeluxeMenus-1.14.1-Release.jar"
echo "ec10a1317152aa57d76eec8cb3e1e7dc7f52e45c7a5d742c0baa1e394496ec20  DeluxeMenus-1.14.1-Release.jar" | sha256sum -c -
curl -sL --fail -o EconomyShopGUI-7.4.0.jar "https://cdn.modrinth.com/data/khsXZqla/versions/hgq1ZuDM/EconomyShopGUI-7.4.0.jar"
echo "122507128283364ce45e1ba7e67c2e495bee20584d84f193d7057db80235866d  EconomyShopGUI-7.4.0.jar" | sha256sum -c -
curl -sL --fail -o EssentialsXChat-2.22.0.jar "https://cdn.modrinth.com/data/2qgyQbO1/versions/2k7YvKOk/EssentialsXChat-2.22.0.jar"
echo "e5b0211f98af1eaba712d9294997639a39209db1fc842394a0923820073ec65a  EssentialsXChat-2.22.0.jar" | sha256sum -c -
curl -sL --fail -o EssentialsXSpawn-2.22.0.jar "https://cdn.modrinth.com/data/sYpvDxGJ/versions/lc5JHiNJ/EssentialsXSpawn-2.22.0.jar"
echo "dd5377c4c921b9b67814209f4f6646ffbb959729003e721ec5e63c47c7c010b8  EssentialsXSpawn-2.22.0.jar" | sha256sum -c -
curl -sL --fail -o FancyHolograms-3.0.0-SNAPSHOT.96.jar "https://cdn.modrinth.com/data/5QNgOj66/versions/a2DBvcjD/FancyHolograms-3.0.0-SNAPSHOT.96.jar"
echo "ba7ce9b97ba4f5fa33eac3808673ae89ddb56cd93ead9eb15878cb731cb83697  FancyHolograms-3.0.0-SNAPSHOT.96.jar" | sha256sum -c -
curl -sL --fail -o FlagWar-0.8.1.jar "https://github.com/TownyAdvanced/FlagWar/releases/download/0.8.1/FlagWar-0.8.1.jar"
echo "823f97805602c93d5ab5755b43c4c7c3d755312f272ba6f285210238d41f4919  FlagWar-0.8.1.jar" | sha256sum -c -
curl -sL --fail -o GravesX-2026.4.9.3.jar "https://cdn.modrinth.com/data/vCFaodCy/versions/4n77mgrV/GravesX-2026.4.9.3.jar"
echo "c88c52ea8ce83e57c26db6d65244b6f16e26e76b0f86c533440c638dab5e6c2c  GravesX-2026.4.9.3.jar" | sha256sum -c -
curl -sL --fail -o Jobs5.2.6.3.jar "https://github.com/Zrips/Jobs/releases/download/v5.2.6.3/Jobs5.2.6.3.jar"
echo "ab0c1605641134bfe39cbdffa12fa30988c1bce236d8f0c2ef68816921e15059  Jobs5.2.6.3.jar" | sha256sum -c -
curl -sL --fail -o PlaceholderAPI-2.12.3.jar "https://cdn.modrinth.com/data/lKEzGugV/versions/pIvQcXW8/PlaceholderAPI-2.12.3.jar"
echo "fde03259f5af6938f3c33eeb4d814000a1adabf1d2304ce14970be81f609a437  PlaceholderAPI-2.12.3.jar" | sha256sum -c -
curl -sL --fail -o QualityArmory.jar "https://cdn.modrinth.com/data/flkUwsSr/versions/Nyr2U0mp/QualityArmory.jar"
echo "3bbf3a9f3794a4bfeec3ee8106859ed1c3e28e6b14100dbc47ceb426671d239e  QualityArmory.jar" | sha256sum -c -
curl -sL --fail -o QuickShop-Hikari-6.3.0.5.jar "https://cdn.modrinth.com/data/ijC5dDkD/versions/VzQRNDFt/QuickShop-Hikari-6.3.0.5.jar"
echo "71426669cb38edd7dda09c2a969ae8288fc29790e859d972b4cb79b7f61e4294  QuickShop-Hikari-6.3.0.5.jar" | sha256sum -c -
curl -sL --fail -o SiegeWar-3.7.0.jar "https://github.com/TownyAdvanced/SiegeWar/releases/download/3.7.0/SiegeWar-3.7.0.jar"
echo "228f759453e163d49e7e733655ff49a8148b8ce8c615bd2dc9cb22381c96642e  SiegeWar-3.7.0.jar" | sha256sum -c -
curl -sL --fail -o SkinsRestorer.jar "https://cdn.modrinth.com/data/TsLS8Py5/versions/kDI5xf0m/SkinsRestorer.jar"
echo "d0e39d8bb2032e53a23ef9c9fc19bc2b8d0c08a130e28a77a9754089b4a1ccc3  SkinsRestorer.jar" | sha256sum -c -
curl -sL --fail -o atrain-3.4.0.jar "https://cdn.modrinth.com/data/YKKoqUX8/versions/WTQTVTqx/atrain-3.4.0.jar"
echo "7b3a75d6e8e1f9e4298eb435d57912ee7de78451576f194fdcf3d588dbe259a2  atrain-3.4.0.jar" | sha256sum -c -
curl -sL --fail -o item-nbt-api-plugin-2.16.2.jar "https://cdn.modrinth.com/data/nfGCP9fk/versions/YbFHnngu/item-nbt-api-plugin-2.16.2.jar"
echo "5808e514107bc6c0b62a71f1bfa0a605e5467c7983c70bae2f41ff31b17e4ef4  item-nbt-api-plugin-2.16.2.jar" | sha256sum -c -
curl -sL --fail -o worldedit-bukkit-7.4.7-beta-01.jar "https://cdn.modrinth.com/data/1u6JkXh5/versions/zKJ4fmA9/worldedit-bukkit-7.4.7-beta-01.jar"
echo "2c93b35abf43251dc82f07cdf22fc1c9496498228359a31267b797970ad0883e  worldedit-bukkit-7.4.7-beta-01.jar" | sha256sum -c -
curl -sL --fail -o worldguard-bukkit-7.0.17.jar "https://cdn.modrinth.com/data/DKY9btbd/versions/pI4UHLJL/worldguard-bukkit-7.0.17.jar"
echo "3f14562509bf01e7680571b6f56932239157ff938f257c3226df3b4088ae54f2  worldguard-bukkit-7.0.17.jar" | sha256sum -c -
curl -sL --fail -o AxTrade-1.29.0.jar "https://cdn.modrinth.com/data/nZSk44a8/versions/g9HsmGdk/AxTrade-1.29.0.jar"
echo "471be1c8caa55153a7abebe305a46127de5364b36eb434596594d89c2c5e4f58  AxTrade-1.29.0.jar" | sha256sum -c -
curl -sL --fail -o Orderium-2.8.1.jar "https://cdn.modrinth.com/data/EH2l9h8i/versions/V13e4x93/Orderium-2.8.1.jar"
echo "52d6b17a5c3ac239968d259b8825b9521c73aff0de581b78d79282de6ff29323  Orderium-2.8.1.jar" | sha256sum -c -
curl -sL --fail -o Bounty.jar "https://cdn.modrinth.com/data/WUdv1Uuo/versions/ieet8vut/Bounty.jar"
echo "7fb21e1b9c4e681e45c17a728fab1595a554247bd8540e9d272b159bd89c1bc7  Bounty.jar" | sha256sum -c -
curl -sL --fail -o MinerTrack-2.1.2.0.jar "https://cdn.modrinth.com/data/O3VQnhG2/versions/Iv7993pf/MinerTrack-2.1.2.0%2Bbukkit.jar"
echo "8704de922044f5b2a5171fccc92a2dae32ddb27a4167c3570af8a83342519a21  MinerTrack-2.1.2.0.jar" | sha256sum -c -
curl -sL --fail -o maptowny-3.0.0-ALPHA-5.jar "https://github.com/TownyAdvanced/MapTowny/releases/download/v3.0.0-alpha-5/maptowny-3.0.0-ALPHA-5.jar"
echo "f53bdd8e2dc8f0f62d71c913ce0df5477ebd248a81c91e9220c4b200f5f1dfd4  maptowny-3.0.0-ALPHA-5.jar" | sha256sum -c -
