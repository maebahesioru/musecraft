package app.hikamers.musecraft;

import org.bukkit.Bukkit;
import org.bukkit.GameMode;
import org.bukkit.Location;
import org.bukkit.command.Command;
import org.bukkit.command.CommandSender;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.Listener;
import org.bukkit.event.player.AsyncPlayerChatEvent;
import org.bukkit.event.player.PlayerCommandPreprocessEvent;
import org.bukkit.event.player.PlayerJoinEvent;
import org.bukkit.event.player.PlayerMoveEvent;
import org.bukkit.event.player.PlayerTeleportEvent;
import org.bukkit.event.player.PlayerToggleSneakEvent;
import org.bukkit.plugin.java.JavaPlugin;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/**
 * MusecraftGuard: security glue only.
 *
 * All gameplay systems are established plugins (EssentialsX/Vault economy,
 * WeaponMechanics guns, Towny + SiegeWar/FlagWar war, TrainCarts railway,
 * EvenMoreFish fishing, EconomyShopGUI/QuickShop shops, Jobs, ...).
 * This class only enforces what no established plugin can: distinguishing
 * gateway bots (offline v3 UUID, loopback proxy only) from premium human
 * spectators (Microsoft auth, v4 UUID), locking humans to attached
 * spectator view (no free-fly xray, no chat), and allowlisting bot commands.
 */
public class MusecraftPlugin extends JavaPlugin implements Listener {
    private final Map<UUID, String> watching = new HashMap<>();

    /* Commands bots may run. Everything else (seed, gamemode, give, eco,
       wm get, lp, worldedit admin, ...) is denied here and by LuckPerms. */
    private static final Set<String> BOT_COMMANDS = Set.of(
        // EssentialsX economy / homes / kits / messaging
        "balance", "bal", "pay", "baltop", "sell", "sellall", "worth",
        "kit", "kits", "spawn", "home", "sethome", "delhome", "homes",
        "tpa", "tpaccept", "tpdeny", "tpahere", "msg", "tell", "r", "reply",
        "warp", "warps", "back", "afk", "near", "seen", "rules", "motd",
        // Shops (EconomyShopGUI / QuickShop-Hikari)
        "shop", "eshop", "qs", "quickshop", "guns", "sellgui",
        "confirm", "cancel",
        // Jobs Reborn
        "jobs",
        // Towny / war
        "town", "t", "nation", "n", "resident", "plot", "towny",
        "sw", "siegewar", "flagwar", "declare", "surrender",
        // TrainCarts
        "train", "cart", "tr", "qa",
        // Fishing / skills / misc established plugins
        "emf", "evenmorefish", "skills", "skill", "stats", "graves",
        "skin", "skins", "combatlog", "cl"
    );

    @Override public void onEnable() {
        getServer().getPluginManager().registerEvents(this, this);
        if (getCommand("watch") != null) getCommand("watch").setExecutor(this);
        getLogger().info("MusecraftGuard enabled (spectator lock + command allowlist only)");
        // PlaceholderAPI expansions (Player/Vault/Server/LuckPerms) are fetched
        // through PlaceholderAPI's own eCloud command once; DeluxeMenus/TAB
        // need %player_name% etc. No console access exists in production.
        Bukkit.getScheduler().runTaskLater(this, () -> {
            java.io.File dir = new java.io.File("plugins/PlaceholderAPI/expansions");
            String[] files = dir.list();
            boolean hasPlayer = false;
            if (files != null) for (String f : files) if (f.toLowerCase().contains("player")) hasPlayer = true;
            if (!hasPlayer) {
                for (String exp : new String[]{"Player", "Vault", "Server", "LuckPerms"}) {
                    Bukkit.dispatchCommand(Bukkit.getConsoleSender(), "papi ecloud download " + exp);
                }
                Bukkit.getScheduler().runTaskLater(this, () ->
                    Bukkit.dispatchCommand(Bukkit.getConsoleSender(), "papi reload"), 200L);
            }
        }, 200L);
    }

    /* Bots are offline accounts (name-based v3 UUID) created by the gateway and
       can only reach the loopback bot proxy. Humans authenticate with Microsoft
       through the online-mode human proxy and always have random v4 UUIDs, so a
       premium account named Muse_* is still treated as a human spectator. */
    static boolean isBot(Player p) {
        return p.getName().startsWith("Muse_") && p.getUniqueId().version() == 3;
    }

    private void msg(Player p, String s) { p.sendMessage("musecraft: " + s); }

    @EventHandler public void onJoin(PlayerJoinEvent e) {
        Player p = e.getPlayer();
        if (isBot(p)) {
            p.setGameMode(GameMode.SURVIVAL);
            // Established-plugin permissions live in the LuckPerms "muse" group.
            Bukkit.dispatchCommand(Bukkit.getConsoleSender(),
                "lp user " + p.getName() + " parent set muse");
            msg(p, "welcome. economy: /balance /pay /shop /sell, jobs: /jobs, "
                + "towns/war: /town /nation /sw, railway: TrainCarts signs, guns: buy in /shop");
        } else {
            p.setGameMode(GameMode.SPECTATOR);
            msg(p, "human spectator mode. /watch <bot|next> to attach to a Muse. free-fly is disabled.");
            Bukkit.getScheduler().runTaskLater(this, () -> attachNext(p), 40L);
        }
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
        if (bots.isEmpty()) { msg(human, "no Muse online yet. waiting at spawn."); return; }
        String cur = watching.get(human.getUniqueId());
        int idx = 0;
        for (int i = 0; i < bots.size(); i++) {
            if (bots.get(i).getName().equals(cur)) idx = (i + 1) % bots.size();
        }
        attach(human, bots.get(idx));
    }

    @EventHandler public void onMove(PlayerMoveEvent e) {
        Player p = e.getPlayer();
        if (isBot(p)) return;
        if (p.getSpectatorTarget() == null && e.getTo() != null) {
            Location from = e.getFrom().clone();
            from.setYaw(e.getTo().getYaw());
            from.setPitch(e.getTo().getPitch());
            e.setTo(from); // look around only, no free-fly
        }
    }

    @EventHandler public void onSneak(PlayerToggleSneakEvent e) {
        if (!isBot(e.getPlayer())) e.setCancelled(true);
    }

    @EventHandler public void onTeleport(PlayerTeleportEvent e) {
        Player p = e.getPlayer();
        if (isBot(p)) return;
        if (e.getCause() == PlayerTeleportEvent.TeleportCause.SPECTATE) e.setCancelled(true);
    }

    @EventHandler public void onCommand(PlayerCommandPreprocessEvent e) {
        Player p = e.getPlayer();
        String raw = e.getMessage().trim();
        String head = raw.startsWith("/")
            ? raw.substring(1).split("\\s+")[0].toLowerCase(Locale.ROOT) : "";
        if (head.contains(":")) head = head.substring(head.indexOf(':') + 1);
        if (isBot(p)) {
            String[] parts = raw.substring(1).split("\\s+");
            String sub = parts.length > 1 ? parts[1].toLowerCase(Locale.ROOT) : "";
            boolean subOk = !(head.equals("qa") && !sub.equals("shop"))
                && !((head.equals("train") || head.equals("tr")) && sub.equals("reload"));
            if (!BOT_COMMANDS.contains(head) || !subOk) {
                e.setCancelled(true);
                msg(p, "command not allowed: /" + head);
            }
        } else if (!head.equals("watch")) {
            e.setCancelled(true);
            msg(p, "humans are spectators. only /watch is available.");
        }
    }

    @EventHandler public void onChat(AsyncPlayerChatEvent e) {
        // Humans must not leak info / give instructions to bots.
        if (!isBot(e.getPlayer())) {
            e.setCancelled(true);
            msg(e.getPlayer(), "spectator chat is disabled.");
        }
    }

    @Override public boolean onCommand(CommandSender sender, Command command, String label, String[] args) {
        if (!(sender instanceof Player p)) { sender.sendMessage("players only"); return true; }
        if (isBot(p)) { msg(p, "watch is for human spectators."); return true; }
        if (args.length == 0 || args[0].equalsIgnoreCase("next")) {
            attachNext(p);
        } else {
            Player target = Bukkit.getPlayerExact(args[0]);
            if (target == null || !isBot(target)) msg(p, "bot not online: " + args[0]);
            else attach(p, target);
        }
        return true;
    }
}
