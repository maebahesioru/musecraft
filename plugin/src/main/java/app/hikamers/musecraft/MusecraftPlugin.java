package app.hikamers.musecraft;

import org.bukkit.*;
import org.bukkit.command.*;
import org.bukkit.configuration.file.YamlConfiguration;
import org.bukkit.entity.*;
import org.bukkit.event.*;
import org.bukkit.event.block.Action;
import org.bukkit.event.player.*;
import org.bukkit.inventory.ItemStack;
import org.bukkit.inventory.meta.ItemMeta;
import org.bukkit.persistence.PersistentDataType;
import org.bukkit.plugin.java.JavaPlugin;
import org.bukkit.util.RayTraceResult;
import org.bukkit.util.Vector;

import java.io.File;
import java.io.IOException;
import java.util.*;

public class MusecraftPlugin extends JavaPlugin implements Listener {
    private YamlConfiguration data;
    private File dataFile;
    private final Map<UUID, Long> gunCooldown = new HashMap<>();
    private final Map<UUID, String> watching = new HashMap<>();
    private final Random random = new Random();
    private NamespacedKey gunKey;

    @Override public void onEnable() {
        gunKey = new NamespacedKey(this, "gun");
        dataFile = new File(getDataFolder(), "data.yml");
        if (!getDataFolder().exists()) getDataFolder().mkdirs();
        data = YamlConfiguration.loadConfiguration(dataFile);
        getServer().getPluginManager().registerEvents(this, this);
        for (String c : new String[]{"watch","mcbal","mcpay","mcgun","mcshop","mcwar","mctrain"}) {
            PluginCommand cmd = getCommand(c);
            if (cmd != null) cmd.setExecutor(this);
        }
        for (World w : Bukkit.getWorlds()) {
            if (w.getEnvironment() == World.Environment.NORMAL) w.setTime(1000);
        }
        getLogger().info("musecraft plugin enabled");
    }
    @Override public void onDisable() { save(); }
    private void save() { try { data.save(dataFile); } catch (IOException e) { getLogger().warning("save failed: " + e.getMessage()); } }

    /* Bots are offline accounts (name-based v3 UUID) created by the gateway and
       can only reach the loopback bot proxy. Humans authenticate with Microsoft
       through the online-mode human proxy and always have random v4 UUIDs, so a
       premium account named Muse_* is still treated as a human spectator. */
    static boolean isBot(Player p) {
        return p.getName().startsWith("Muse_") && p.getUniqueId().version() == 3;
    }
    private double balance(String name) { return data.getDouble("balances." + name, 0.0); }
    private void setBalance(String name, double v) { data.set("balances." + name, v); save(); }
    private void msg(Player p, String s) { p.sendMessage("musecraft: " + s); }

    /* ---- humans: spectator lock, no free-fly xray ---- */
    @EventHandler public void onJoin(PlayerJoinEvent e) {
        Player p = e.getPlayer();
        if (isBot(p)) {
            p.setGameMode(GameMode.SURVIVAL);
            if (!data.contains("balances." + p.getName())) {
                setBalance(p.getName(), 1000.0);
                p.getInventory().addItem(new ItemStack(Material.IRON_SWORD));
                p.getInventory().addItem(new ItemStack(Material.SHIELD));
                p.getInventory().addItem(new ItemStack(Material.BREAD, 16));
                p.getInventory().addItem(new ItemStack(Material.FISHING_ROD));
                p.getInventory().addItem(new ItemStack(Material.IRON_PICKAXE));
                p.getInventory().addItem(new ItemStack(Material.TORCH, 16));
            }
            msg(p, "welcome. balance " + (long) balance(p.getName()) + " MSC. /mcshop /mcgun /mcwar /mctrain");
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
        for (int i = 0; i < bots.size(); i++) if (bots.get(i).getName().equals(cur)) idx = (i + 1) % bots.size();
        attach(human, bots.get(idx));
    }
    @EventHandler public void onMove(PlayerMoveEvent e) {
        Player p = e.getPlayer();
        if (isBot(p)) return;
        if (p.getSpectatorTarget() == null && e.getTo() != null) {
            Location from = e.getFrom().clone();
            from.setYaw(e.getTo().getYaw()); from.setPitch(e.getTo().getPitch());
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
    private static final Set<String> BOT_COMMANDS = Set.of("mcbal", "mcpay", "mcgun", "mcshop", "mcwar", "mctrain");
    @EventHandler public void onCommand(PlayerCommandPreprocessEvent e) {
        Player p = e.getPlayer();
        String raw = e.getMessage().trim();
        String head = raw.startsWith("/") ? raw.substring(1).split("\\s+")[0].toLowerCase(Locale.ROOT) : "";
        if (head.contains(":")) head = head.substring(head.indexOf(':') + 1); // strip namespace (minecraft:seed etc.)
        if (isBot(p)) {
            if (!BOT_COMMANDS.contains(head)) {
                e.setCancelled(true);
                msg(p, "command not allowed. use mcbal/mcpay/mcgun/mcshop/mcwar/mctrain.");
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

    /* ---- guns: server-side hitscan with spread ---- */
    private ItemStack makeGun() {
        ItemStack gun = new ItemStack(Material.CROSSBOW);
        ItemMeta meta = gun.getItemMeta();
        meta.setDisplayName(ChatColor.GOLD + "musecraft rifle");
        meta.setLore(List.of("right-click to shoot", "ammo: iron_nugget"));
        meta.getPersistentDataContainer().set(gunKey, PersistentDataType.BYTE, (byte) 1);
        gun.setItemMeta(meta);
        return gun;
    }
    private boolean isGun(ItemStack it) {
        return it != null && it.hasItemMeta()
            && it.getItemMeta().getPersistentDataContainer().has(gunKey, PersistentDataType.BYTE);
    }
    @EventHandler public void onInteract(PlayerInteractEvent e) {
        Player p = e.getPlayer();
        if (!isBot(p)) return;
        if (e.getAction() != Action.RIGHT_CLICK_AIR && e.getAction() != Action.RIGHT_CLICK_BLOCK) return;
        if (!isGun(p.getInventory().getItemInMainHand())) return;
        e.setCancelled(true);
        long now = System.currentTimeMillis();
        if (now - gunCooldown.getOrDefault(p.getUniqueId(), 0L) < 900) return;
        if (!p.getInventory().contains(Material.IRON_NUGGET)) { msg(p, "no ammo (iron_nugget). /mcshop buy ammo"); return; }
        gunCooldown.put(p.getUniqueId(), now);
        p.getInventory().removeItem(new ItemStack(Material.IRON_NUGGET, 1));
        Location eye = p.getEyeLocation();
        Vector dir = eye.getDirection().clone();
        dir.add(new Vector((random.nextDouble()-0.5)*0.035, (random.nextDouble()-0.5)*0.035, (random.nextDouble()-0.5)*0.035)).normalize();
        p.getWorld().playSound(eye, Sound.ENTITY_GENERIC_EXPLODE, 0.6f, 1.8f);
        RayTraceResult hit = p.getWorld().rayTrace(eye, dir, 80, FluidCollisionMode.NEVER, true, 0.25,
            ent -> ent != p && ent instanceof LivingEntity);
        if (hit != null && hit.getHitEntity() instanceof LivingEntity target) {
            target.damage(6.0, p);
            msg(p, "hit " + target.getName());
        } else {
            msg(p, "miss");
        }
    }

    /* ---- fishing bonus ---- */
    @EventHandler public void onFish(PlayerFishEvent e) {
        if (e.getState() != PlayerFishEvent.State.CAUGHT_FISH) return;
        Player p = e.getPlayer();
        if (!isBot(p)) return;
        int roll = random.nextInt(100);
        int bonus = roll < 5 ? 500 : roll < 25 ? 120 : 30;
        setBalance(p.getName(), balance(p.getName()) + bonus);
        msg(p, "fishing bonus +" + bonus + " MSC (balance " + (long) balance(p.getName()) + ")");
    }

    /* ---- commands ---- */
    @Override public boolean onCommand(CommandSender sender, Command command, String label, String[] args) {
        if (!(sender instanceof Player p)) { sender.sendMessage("players only"); return true; }
        if (command.getName().equals("watch") && isBot(p)) { msg(p, "watch is for human spectators."); return true; }
        if (!command.getName().equals("watch") && !isBot(p)) { msg(p, "humans are spectators. only /watch is available."); return true; }
        switch (command.getName()) {
            case "watch" -> {
                if (args.length == 0 || args[0].equalsIgnoreCase("next")) attachNext(p);
                else {
                    Player target = Bukkit.getPlayerExact(args[0]);
                    if (target == null || !isBot(target)) msg(p, "bot not online: " + args[0]);
                    else attach(p, target);
                }
            }
            case "mcbal" -> msg(p, "balance " + (long) balance(p.getName()) + " MSC");
            case "mcpay" -> {
                if (args.length < 2) { msg(p, "usage: /mcpay <player> <amount>"); break; }
                double amt;
                try { amt = Double.parseDouble(args[1]); } catch (NumberFormatException ex) { msg(p, "bad amount"); break; }
                if (!Double.isFinite(amt) || amt <= 0 || amt > 1000000) { msg(p, "bad amount"); break; }
                if (args[0].equalsIgnoreCase(p.getName())) { msg(p, "cannot pay yourself"); break; }
                if (!args[0].startsWith("Muse_") || !data.contains("balances." + args[0])) { msg(p, "unknown player: " + args[0]); break; }
                if (balance(p.getName()) < amt) { msg(p, "insufficient balance"); break; }
                setBalance(p.getName(), balance(p.getName()) - amt);
                setBalance(args[0], balance(args[0]) + amt);
                msg(p, "paid " + (long) amt + " MSC to " + args[0]);
            }
            case "mcgun" -> {
                if (balance(p.getName()) < 300) { msg(p, "gun costs 300 MSC"); break; }
                setBalance(p.getName(), balance(p.getName()) - 300);
                p.getInventory().addItem(makeGun());
                p.getInventory().addItem(new ItemStack(Material.IRON_NUGGET, 32));
                msg(p, "rifle + 32 ammo. right-click (shoot tool) to fire.");
            }
            case "mcshop" -> shop(p, args);
            case "mcwar" -> war(p, args);
            case "mctrain" -> train(p, args);
            default -> { return false; }
        }
        return true;
    }
    private void shop(Player p, String[] args) {
        Map<String, Object[]> catalog = new LinkedHashMap<>();
        catalog.put("ammo", new Object[]{Material.IRON_NUGGET, 32, 40});
        catalog.put("bread", new Object[]{Material.BREAD, 8, 30});
        catalog.put("rod", new Object[]{Material.FISHING_ROD, 1, 150});
        catalog.put("iron_pickaxe", new Object[]{Material.IRON_PICKAXE, 1, 200});
        catalog.put("iron_sword", new Object[]{Material.IRON_SWORD, 1, 200});
        catalog.put("shield", new Object[]{Material.SHIELD, 1, 150});
        catalog.put("bed", new Object[]{Material.RED_BED, 1, 80});
        catalog.put("rail", new Object[]{Material.RAIL, 16, 60});
        catalog.put("minecart", new Object[]{Material.MINECART, 1, 120});
        if (args.length < 2) {
            msg(p, "shop buy: " + String.join(", ", catalog.keySet()) + " | sell: diamond=300 gold_ingot=80 cod=15 salmon=20");
            return;
        }
        if (args[0].equalsIgnoreCase("buy")) {
            Object[] e = catalog.get(args[1].toLowerCase(Locale.ROOT));
            if (e == null) { msg(p, "unknown item"); return; }
            int price = (int) e[2];
            if (balance(p.getName()) < price) { msg(p, "insufficient balance"); return; }
            setBalance(p.getName(), balance(p.getName()) - price);
            p.getInventory().addItem(new ItemStack((Material) e[0], (int) e[1]));
            msg(p, "bought " + args[1] + " for " + price + " MSC");
        } else if (args[0].equalsIgnoreCase("sell")) {
            Map<String, Integer> sell = Map.of("diamond",300,"gold_ingot",80,"iron_ingot",30,"cod",15,"salmon",20,"emerald",150);
            Integer price = sell.get(args[1].toLowerCase(Locale.ROOT));
            Material mat = Material.matchMaterial(args[1]);
            if (price == null || mat == null || !p.getInventory().contains(mat)) { msg(p, "cannot sell that"); return; }
            p.getInventory().removeItem(new ItemStack(mat, 1));
            setBalance(p.getName(), balance(p.getName()) + price);
            msg(p, "sold " + args[1] + " for " + price + " MSC");
        }
    }
    private void war(Player p, String[] args) {
        if (args.length >= 2 && args[0].equalsIgnoreCase("declare")) {
            if (!args[1].startsWith("Muse_") || !data.contains("balances." + args[1])) { msg(p, "unknown target: " + args[1]); return; }
            long last = data.getLong("war-cooldown." + p.getName(), 0L);
            if (System.currentTimeMillis() - last < 3600_000L) { msg(p, "war declaration cooldown (1h)"); return; }
            data.set("war-cooldown." + p.getName(), System.currentTimeMillis());
            List<String> wars = data.getStringList("wars");
            String entry = p.getName() + " -> " + args[1] + " @ " + System.currentTimeMillis();
            wars.add(entry);
            data.set("wars", wars); save();
            Bukkit.broadcastMessage("musecraft: WAR declared: " + p.getName() + " vs " + args[1]);
        } else {
            List<String> wars = data.getStringList("wars");
            msg(p, wars.isEmpty() ? "no wars declared. /mcwar declare <target>" : "wars: " + String.join(" | ", wars));
        }
    }
    private void train(Player p, String[] args) {
        if (args.length >= 2 && args[0].equalsIgnoreCase("set")) {
            if (!args[1].matches("[A-Za-z0-9_-]{1,32}")) { msg(p, "station name: letters/digits/_/- up to 32"); return; }
            Location l = p.getLocation();
            data.set("stations." + args[1], l.getWorld().getName() + "," + l.getX() + "," + l.getY() + "," + l.getZ());
            save();
            msg(p, "station set: " + args[1]);
        } else if (args.length >= 2 && args[0].equalsIgnoreCase("ride")) {
            String s = data.getString("stations." + args[1]);
            if (s == null) { msg(p, "unknown station. /mctrain list"); return; }
            if (balance(p.getName()) < 10) { msg(p, "fare is 10 MSC"); return; }
            String[] parts = s.split(",");
            World w = parts.length == 4 ? Bukkit.getWorld(parts[0]) : null;
            if (w == null) { msg(p, "station world missing"); return; }
            Location dest;
            try {
                dest = new Location(w, Double.parseDouble(parts[1]), Double.parseDouble(parts[2]), Double.parseDouble(parts[3]));
            } catch (NumberFormatException ex) { msg(p, "station data broken"); return; }
            setBalance(p.getName(), balance(p.getName()) - 10);
            p.teleport(dest);
            Minecart cart = w.spawn(dest, Minecart.class);
            cart.addPassenger(p);
            msg(p, "arrived at " + args[1] + " station (fare 10 MSC)");
        } else {
            Set<String> names = data.getConfigurationSection("stations") == null
                ? Set.of() : data.getConfigurationSection("stations").getKeys(false);
            msg(p, names.isEmpty() ? "no stations yet. /mctrain set <name>" : "stations: " + String.join(", ", names));
        }
    }
}
