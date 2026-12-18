package app.hikamers.musecraft;

import java.io.File;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.bukkit.Bukkit;
import org.bukkit.GameMode;
import org.bukkit.command.Command;
import org.bukkit.command.CommandSender;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.Listener;
import org.bukkit.event.player.AsyncPlayerChatEvent;
import org.bukkit.event.player.PlayerCommandPreprocessEvent;
import org.bukkit.event.player.PlayerGameModeChangeEvent;
import org.bukkit.event.player.PlayerInteractEvent;
import org.bukkit.event.player.PlayerJoinEvent;
import org.bukkit.event.player.PlayerMoveEvent;
import org.bukkit.event.player.PlayerTeleportEvent;
import org.bukkit.event.player.PlayerToggleSneakEvent;
import org.bukkit.event.entity.EntityDamageByEntityEvent;
import org.bukkit.event.entity.EntityDamageEvent;
import org.bukkit.event.entity.EntityPickupItemEvent;
import org.bukkit.event.entity.EntityTargetLivingEntityEvent;
import org.bukkit.event.entity.FoodLevelChangeEvent;
import org.bukkit.event.block.BlockBreakEvent;
import org.bukkit.event.block.BlockPlaceEvent;
import org.bukkit.event.player.PlayerBucketEmptyEvent;
import org.bukkit.event.player.PlayerBucketFillEvent;
import org.bukkit.event.player.PlayerRespawnEvent;
import org.bukkit.event.player.PlayerQuitEvent;
import org.bukkit.entity.Mob;
import org.bukkit.event.player.PlayerDropItemEvent;
import org.bukkit.event.player.PlayerInteractEntityEvent;
import org.bukkit.plugin.java.JavaPlugin;
import org.bukkit.scoreboard.Scoreboard;
import org.bukkit.scoreboard.Team;
import org.bukkit.configuration.file.YamlConfiguration;

/**
 * MusecraftGuard: security glue only.
 * Bots are gateway Mineflayer accounts: name Muse_* AND offline (v3) UUID.
 * Everyone else is a human spectator, including Bedrock players arriving via
 * Geyser/Floodgate on the human Velocity proxy (Floodgate usernames carry the
 * "." prefix and their UUIDs are never v3, so they can never be bots).
 * All gameplay is established plugins; this only locks humans to spectating
 * and restricts bot commands to an allowlist (seed stays secret).
 */
public class MusecraftPlugin extends JavaPlugin implements Listener {
    private final Map<UUID, String> watching = new HashMap<>();
    private final Set<UUID> adminMode = new HashSet<>();
    // botName -> nick, persisted in nicks.yml so tab/overhead/chat survive restarts
    private final Map<String, String> nicks = new HashMap<>();

    private static final Set<String> BOT_COMMANDS = Set.of(
        "balance","bal","pay","baltop","sell","sellall","worth","kit","kits","spawn",
        "home","sethome","delhome","homes","tpa","tpaccept","tpdeny","tpahere","msg",
        "tell","r","reply","warp","warps","back","afk","near","seen","rules","motd",
        "shop","eshop","qs","quickshop","guns","sellgui","confirm","cancel","jobs",
        "town","t","nation","n","resident","plot","towny","sw","siegewar","flagwar",
        "declare","surrender","train","cart","tr","qa","emf","evenmorefish","skills",
        "skill","stats","graves","skin","skins","combatlog","cl",
        // trade / buy orders / bounty (2026-12-18)
        "trade","axtrade","order","orders","bounty","bounties",
        // bank / auction house / stock market (2026-12-17)
        "ah","bank","atm","invest",
        // quests: Quests + BetonQuest player commands only, no admin (2026-12-17)
        "quests","quest","journal","backpack","compass","cancelquest","questlang","betonquestanswer",
        // vehicles: Movecraft player commands only, no reloadtypes/admin (2026-12-17)
        "pilot","release","cruise","rotate","contacts","craftinfo","crafttype","manoverboard","scuttle",
        // display name (EssentialsX nick), own name only (2026-12-18)
        "nick","nickname");

    @Override public void onEnable() {
        loadNicks();
        getServer().getPluginManager().registerEvents(this, this);
        if (getCommand("watch") != null) getCommand("watch").setExecutor(this);
        getLogger().info("MusecraftGuard enabled (spectator lock + command allowlist only)");
        // Enforce spectator state every second: other plugins / respawn /
        // gamemode changes must never leave a human in survival.
        Bukkit.getScheduler().runTaskTimer(this, () -> {
            for (Player p : Bukkit.getOnlinePlayers()) {
                if (isBot(p)) {
                    // Pure survival, no cheats: a bot must never keep a
                    // persisted invulnerable/flight flag (e.g. from a
                    // spectator or god-mode state) or leave survival.
                    if (p.getGameMode() != GameMode.SURVIVAL)
                        p.setGameMode(GameMode.SURVIVAL);
                    p.setInvulnerable(false);
                    p.setAllowFlight(false);
                    if (p.isFlying()) p.setFlying(false);
                    continue;
                }
                if (isExempt(p)) continue;
                if (p.getGameMode() != GameMode.ADVENTURE && p.getGameMode() != GameMode.SPECTATOR)
                    freeSpectate(p);
                else if (p.getGameMode() == GameMode.SPECTATOR && p.getSpectatorTarget() == null)
                    freeSpectate(p);
                p.setInvulnerable(true);
                p.setAllowFlight(true);
                p.setHealth(Math.min(p.getHealth() <= 0 ? 20 : p.getHealth(), 20));
                if (p.getHealth() < 20) p.setHealth(20);
                p.setFoodLevel(20);
                p.setFireTicks(0);
                for (org.bukkit.entity.Entity e : p.getNearbyEntities(64, 64, 64))
                    if (e instanceof Mob m && m.getTarget() != null
                            && m.getTarget().getUniqueId().equals(p.getUniqueId()))
                        m.setTarget(null);
            }
        }, 20L, 20L);
        Bukkit.getScheduler().runTaskLater(this, () -> {
            String[] files = new File("plugins/PlaceholderAPI/expansions").list();
            boolean hasPlayer = false;
            if (files != null) for (String f : files)
                if (f.toLowerCase(Locale.ROOT).contains("player")) hasPlayer = true;
            if (!hasPlayer) {
                for (String e : new String[]{"Player","Vault","Server","LuckPerms"})
                    Bukkit.dispatchCommand(Bukkit.getConsoleSender(), "papi ecloud download " + e);
                Bukkit.getScheduler().runTaskLater(this,
                    () -> Bukkit.dispatchCommand(Bukkit.getConsoleSender(), "papi reload"), 200L);
            }
        }, 200L);
    }

    static boolean isBot(Player p) {
        return p.getName().startsWith("Muse_") && p.getUniqueId().version() == 3;
    }

    /** Bedrock human via Floodgate: "." username prefix, never a bot. */
    static boolean isBedrock(Player p) {
        return p.getName().startsWith(".");
    }

    /** Server administrator (the owner account): OP or musecraft.admin.
        Exempt from the human spectator lock. Bots are never OP. */
    static boolean isAdmin(Player p) {
        return !isBot(p) && (p.isOp() || p.hasPermission("musecraft.admin"));
    }

    /** Spectator lock exemption: only while admin mode is explicitly on
        (/watch admin). Admins spectate by default like everyone else. */
    boolean isExempt(Player p) {
        return isAdmin(p) && adminMode.contains(p.getUniqueId());
    }

    private void msg(Player p, String s) { p.sendMessage("musecraft: " + s); }

    @EventHandler public void onJoin(PlayerJoinEvent e) {
        Player p = e.getPlayer();
        if (isBot(p)) {
            p.setGameMode(GameMode.SURVIVAL);
            p.setInvulnerable(false);
            p.setAllowFlight(false);
            p.setFlying(false);
            String savedNick = nicks.get(p.getName());
            if (savedNick != null) applyNick(p, savedNick);
            Bukkit.dispatchCommand(Bukkit.getConsoleSender(),
                "lp user " + p.getName() + " parent set muse");
            msg(p, "welcome. economy: /balance /pay /shop /sell, bank: /bank, auction: /ah, stocks: /invest, jobs: /jobs, towns/war: /town /nation /sw, railway: atrain, guns: buy in /shop, quests: /quests /quest /journal, vehicles: /pilot /cruise /release");
        } else if (isAdmin(p)) {
            // Administrator spectates by default (invulnerable, no mob
            // targeting, no block breaking). /watch admin toggles full
            // admin mode; inventory/balance are never cleared.
            adminMode.remove(p.getUniqueId());
            freeSpectate(p);
            msg(p, "administrator, free spectating (fly with double-tap space). /watch next: attach, /watch free: detach, /watch admin: admin mode on/off.");
        } else {
            // Essentials gives the newbie starter kit + starting balance to
            // every first join, humans included. Spectators must hold
            // nothing, so clear now and again after Essentials has run.
            clearHuman(p);
            freeSpectate(p);
            msg(p, "human spectator mode" + (isBedrock(p) ? " (Bedrock)" : "")
                + ". move freely (double-tap space to fly). /watch next: attach to a Muse, /watch free: detach.");
            for (long d : new long[]{20L, 60L})
                Bukkit.getScheduler().runTaskLater(this, () -> { if (p.isOnline()) clearHuman(p); }, d);
            // No auto-attach: humans start in free spectating (adventure +
            // flight). Attaching is explicit only, via /watch next|<bot>.
        }
    }

    private void clearHuman(Player p) {
        p.getInventory().clear();
        p.getInventory().setArmorContents(null);
        p.getEnderChest().clear();
        p.setExp(0f); p.setLevel(0);
        Bukkit.dispatchCommand(Bukkit.getConsoleSender(), "eco set " + p.getName() + " 0");
        Bukkit.dispatchCommand(Bukkit.getConsoleSender(), "advancement revoke " + p.getName() + " everything");
    }

    /* Free spectating: adventure + flight. Collision stops clipping
       through solid blocks/xray, while cave entrances stay enterable, adventure + cancelled interact/pickup/drop/damage
       stops any world effect, and the inventory stays empty. */
    private void freeSpectate(Player p) {
        if (p.getGameMode() == GameMode.SPECTATOR) p.setSpectatorTarget(null);
        p.setGameMode(GameMode.ADVENTURE);
        p.setAllowFlight(true);
        p.setFlySpeed(0.1f);
        p.setFlying(true);
        p.setInvulnerable(true);
        watching.remove(p.getUniqueId());
    }

    private List<Player> botsOnline() {
        List<Player> out = new ArrayList<>();
        for (Player p : Bukkit.getOnlinePlayers()) if (isBot(p)) out.add(p);
        out.sort(Comparator.comparing(Player::getName));
        return out;
    }

    private void attach(Player human, Player bot) {
        human.setGameMode(GameMode.SPECTATOR);
        human.teleport(bot.getLocation());
        human.setSpectatorTarget(bot);
        watching.put(human.getUniqueId(), bot.getName());
        msg(human, "watching " + bot.getName());
    }

    private void attachNext(Player human) {
        List<Player> bots = botsOnline();
        if (bots.isEmpty()) { msg(human, "no Muse online yet. free spectating; /watch next when one joins."); return; }
        String cur = watching.get(human.getUniqueId());
        int idx = 0;
        for (int i = 0; i < bots.size(); i++)
            if (bots.get(i).getName().equals(cur)) idx = (i + 1) % bots.size();
        attach(human, bots.get(idx));
    }

    @EventHandler public void onMove(PlayerMoveEvent e) {
        Player p = e.getPlayer();
        if (isBot(p) || isExempt(p)) return;
        // Vanilla sneak-detach leaves a targetless spectator; convert to
        // free spectating instead of freezing them in place.
        if (p.getGameMode() == GameMode.SPECTATOR && p.getSpectatorTarget() == null)
            freeSpectate(p);
        // No surface clamp: free spectating may descend into caves and
        // underground areas through real openings. Adventure-mode
        // collision still prevents clipping through solid blocks/xray.
    }

    @EventHandler public void onPickup(EntityPickupItemEvent e) {
        if (e.getEntity() instanceof Player p && !isBot(p) && !isExempt(p)) e.setCancelled(true);
    }

    @EventHandler public void onDrop(PlayerDropItemEvent e) {
        if (!isBot(e.getPlayer()) && !isExempt(e.getPlayer())) e.setCancelled(true);
    }

    @EventHandler public void onDamage(EntityDamageEvent e) {
        if (e.getEntity() instanceof Player p && !isBot(p) && !isExempt(p)) e.setCancelled(true);
    }

    @EventHandler public void onDamageBy(EntityDamageByEntityEvent e) {
        if (e.getDamager() instanceof Player p && !isBot(p) && !isExempt(p)) e.setCancelled(true);
    }

    @EventHandler public void onInteractEntity(PlayerInteractEntityEvent e) {
        if (!isBot(e.getPlayer()) && !isExempt(e.getPlayer())) e.setCancelled(true);
    }

    @EventHandler public void onSneak(PlayerToggleSneakEvent e) {
        // Sneak explicitly detaches from a watched bot back to free
        // spectating. Do not rely on vanilla detach + onMove: an attached
        // spectator may not generate move events, leaving them locked to
        // the bot's viewpoint and unable to fly.
        Player p = e.getPlayer();
        if (!e.isSneaking() || isBot(p) || isExempt(p)) return;
        if (p.getGameMode() == GameMode.SPECTATOR && p.getSpectatorTarget() != null) {
            freeSpectate(p);
            msg(p, "free spectating. /watch next to attach to a Muse.");
        }
    }

    @EventHandler public void onTeleport(PlayerTeleportEvent e) {
        if (isBot(e.getPlayer()) || isExempt(e.getPlayer())) return;
        if (e.getCause() == PlayerTeleportEvent.TeleportCause.SPECTATE) e.setCancelled(true);
    }

    @EventHandler public void onGameModeChange(PlayerGameModeChangeEvent e) {
        if (!isBot(e.getPlayer()) && !isExempt(e.getPlayer()) && e.getNewGameMode() != GameMode.SPECTATOR && e.getNewGameMode() != GameMode.ADVENTURE)
            e.setCancelled(true);
    }

    @EventHandler public void onInteract(PlayerInteractEvent e) {
        if (!isBot(e.getPlayer()) && !isExempt(e.getPlayer())) e.setCancelled(true);
    }

    @EventHandler public void onCommand(PlayerCommandPreprocessEvent e) {
        Player p = e.getPlayer();
        String raw = e.getMessage().trim();
        String head = raw.startsWith("/")
            ? raw.substring(1).split("\\s+")[0].toLowerCase(Locale.ROOT) : "";
        if (head.contains(":")) head = head.substring(head.indexOf(':') + 1);
        if (isBot(p)) {
            String[] parts = raw.substring(1).split("\\s+");
            String arg = parts.length > 1 ? parts[1].toLowerCase(Locale.ROOT) : "";
            boolean blocked = (head.equals("qa") && !arg.equals("shop"))
                || ((head.equals("train") || head.equals("tr")) && arg.equals("reload"));
            if (!BOT_COMMANDS.contains(head) || blocked) {
                e.setCancelled(true);
                msg(p, "command not allowed: /" + head);
            } else if (head.equals("nick") || head.equals("nickname")) {
                // Handle nick ourselves (not EssentialsX): sync displayName,
                // tab list, overhead team prefix and chat in one place.
                e.setCancelled(true);
                String err = nickError(p, parts);
                if (err != null) { msg(p, err); }
                else if (parts[1].equalsIgnoreCase("off")) {
                    nicks.remove(p.getName()); saveNicks(); clearNick(p);
                    msg(p, "display name reset to " + p.getName());
                } else {
                    nicks.put(p.getName(), parts[1]); saveNicks(); applyNick(p, parts[1]);
                    msg(p, "display name set to " + parts[1] + " (" + p.getName() + ")");
                }
            }
        } else if (isAdmin(p)) {
            // Administrator: all commands allowed.
        } else if (!head.equals("watch")) {
            e.setCancelled(true);
            msg(p, "humans are spectators. only /watch is available.");
        }
    }


    /* Nick sync (2026-12-18): displayName (chat), playerListName (tab),
       customName and a scoreboard team prefix (overhead nametag shows
       "nick (Muse_xxxxxx)" so the real ID stays visible against
       impersonation). nick off clears all of it. */
    @SuppressWarnings("deprecation")
    private void applyNick(Player p, String nick) {
        p.setDisplayName(nick);
        p.setPlayerListName(nick + " (" + p.getName() + ")");
        p.setCustomName(nick);
        p.setCustomNameVisible(true);
        Scoreboard sb = Bukkit.getScoreboardManager().getMainScoreboard();
        String teamName = "mc_" + p.getName().substring(5);
        Team team = sb.getTeam(teamName);
        if (team == null) team = sb.registerNewTeam(teamName);
        team.setPrefix(nick + " (");
        team.setSuffix(")");
        if (!team.hasEntry(p.getName())) team.addEntry(p.getName());
    }

    @SuppressWarnings("deprecation")
    private void clearNick(Player p) {
        p.setDisplayName(p.getName());
        p.setPlayerListName(p.getName());
        p.setCustomName(null);
        p.setCustomNameVisible(false);
        Scoreboard sb = Bukkit.getScoreboardManager().getMainScoreboard();
        Team team = sb.getTeam("mc_" + p.getName().substring(5));
        if (team != null) team.unregister();
    }

    private File nicksFile() { return new File(getDataFolder(), "nicks.yml"); }

    private void loadNicks() {
        try {
            if (!nicksFile().exists()) return;
            YamlConfiguration y = YamlConfiguration.loadConfiguration(nicksFile());
            for (String k : y.getKeys(false)) nicks.put(k, y.getString(k));
        } catch (Exception ex) { getLogger().warning("nicks load failed: " + ex); }
    }

    private void saveNicks() {
        try {
            getDataFolder().mkdirs();
            YamlConfiguration y = new YamlConfiguration();
            nicks.forEach(y::set);
            y.save(nicksFile());
        } catch (Exception ex) { getLogger().warning("nicks save failed: " + ex); }
    }

    /* Display-name anti-impersonation (mirrors the gateway check): own
       nick only, no Muse_* bot-name form, no other online player's name,
       no reserved/admin names, no color codes. "nick off" resets. */
    private static final Set<String> RESERVED_NICKS = Set.of(
        "maebahesioru","admin","administrator","owner","operator","op",
        "console","server","musecraft","notch","herobrine");
    private String nickError(Player p, String[] parts) {
        if (parts.length != 2) return "usage: /nick <display_name> | /nick off (own display name only)";
        String name = parts[1];
        if (name.equalsIgnoreCase("off")) return null;
        if (!name.matches("^[\\p{L}\\p{N}_-]{1,16}$"))
            return "display name must be 1-16 letters/numbers/_/- (no color codes or spaces)";
        String lower = name.toLowerCase(Locale.ROOT);
        if (lower.startsWith("muse_") || lower.equals("muse"))
            return "display name must not use the Muse_ bot-name form";
        if (RESERVED_NICKS.contains(lower)) return "that display name is reserved";
        for (Player other : Bukkit.getOnlinePlayers()) {
            if (other.getUniqueId().equals(p.getUniqueId())) continue;
            if (other.getName().equalsIgnoreCase(name))
                return "that display name belongs to another player";
        }
        return null;
    }

    @EventHandler public void onTarget(EntityTargetLivingEntityEvent e) {
        if (e.getTarget() instanceof Player p && !isBot(p) && !isExempt(p)) {
            e.setCancelled(true);
            if (e.getEntity() instanceof Mob m) m.setTarget(null);
        }
    }

    @EventHandler public void onBlockBreak(BlockBreakEvent e) {
        if (!isBot(e.getPlayer()) && !isExempt(e.getPlayer())) e.setCancelled(true);
    }

    @EventHandler public void onBlockPlace(BlockPlaceEvent e) {
        if (!isBot(e.getPlayer()) && !isExempt(e.getPlayer())) e.setCancelled(true);
    }

    @EventHandler public void onBucketFill(PlayerBucketFillEvent e) {
        if (!isBot(e.getPlayer()) && !isExempt(e.getPlayer())) e.setCancelled(true);
    }

    @EventHandler public void onBucketEmpty(PlayerBucketEmptyEvent e) {
        if (!isBot(e.getPlayer()) && !isExempt(e.getPlayer())) e.setCancelled(true);
    }

    @EventHandler public void onFood(FoodLevelChangeEvent e) {
        if (e.getEntity() instanceof Player p && !isBot(p) && !isExempt(p)) e.setCancelled(true);
    }

    @EventHandler public void onRespawn(PlayerRespawnEvent e) {
        Player p = e.getPlayer();
        if (isBot(p)) {
            Bukkit.getScheduler().runTaskLater(this, () -> {
                if (!p.isOnline()) return;
                p.setGameMode(GameMode.SURVIVAL);
                p.setInvulnerable(false);
                p.setAllowFlight(false);
                p.setFlying(false);
            }, 1L);
            return;
        }
        if (isExempt(p)) return;
        // Death must never drop a spectator into survival.
        Bukkit.getScheduler().runTaskLater(this, () -> {
            if (!p.isOnline() || isExempt(p)) return;
            freeSpectate(p);
        }, 1L);
    }

    @EventHandler public void onQuit(PlayerQuitEvent e) {
        adminMode.remove(e.getPlayer().getUniqueId());
        watching.remove(e.getPlayer().getUniqueId());
    }

    @EventHandler public void onChat(AsyncPlayerChatEvent e) {
        if (!isBot(e.getPlayer()) && !isAdmin(e.getPlayer())) {
            e.setCancelled(true);
            msg(e.getPlayer(), "spectator chat is disabled.");
        }
    }

    @Override public boolean onCommand(CommandSender sender, Command command, String label, String[] args) {
        if (!(sender instanceof Player p)) { sender.sendMessage("players only"); return true; }
        if (isBot(p)) { msg(p, "watch is for human spectators."); return true; }
        if (args.length > 0 && args[0].equalsIgnoreCase("admin")) {
            if (!isAdmin(p)) { msg(p, "admin only."); return true; }
            if (adminMode.remove(p.getUniqueId())) {
                freeSpectate(p);
                msg(p, "admin mode OFF. spectator mode.");
            } else {
                adminMode.add(p.getUniqueId());
                if (p.getGameMode() == GameMode.SPECTATOR) p.setSpectatorTarget(null);
                p.setGameMode(GameMode.SURVIVAL);
                p.setAllowFlight(true);
                p.setInvulnerable(false);
                watching.remove(p.getUniqueId());
                msg(p, "admin mode ON. full control. /watch admin again to return to spectating.");
            }
        } else if (args.length > 0 && (args[0].equalsIgnoreCase("free") || args[0].equalsIgnoreCase("off"))) {
            if (isExempt(p)) adminMode.remove(p.getUniqueId());
            freeSpectate(p);
            msg(p, "free spectating. /watch next to attach to a Muse.");
        } else if (args.length == 0 || args[0].equalsIgnoreCase("next")) {
            attachNext(p);
        } else {
            Player target = Bukkit.getPlayerExact(args[0]);
            if (target == null || !isBot(target)) msg(p, "bot not online: " + args[0]);
            else attach(p, target);
        }
        return true;
    }
}
