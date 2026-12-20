package xyz.lisyansk.ops;

import com.mojang.authlib.GameProfile;
import com.mojang.brigadier.arguments.BoolArgumentType;
import com.mojang.brigadier.arguments.IntegerArgumentType;
import com.mojang.brigadier.arguments.StringArgumentType;
import com.mojang.brigadier.exceptions.CommandSyntaxException;
import com.mojang.brigadier.exceptions.SimpleCommandExceptionType;
import java.util.UUID;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.commands.Commands;
import net.minecraft.commands.arguments.UuidArgument;
import net.minecraft.network.chat.Component;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.server.players.PlayerList;
import net.minecraft.server.players.ServerOpList;
import net.minecraft.server.players.ServerOpListEntry;
import net.minecraft.server.players.UserWhiteList;
import net.minecraft.server.players.UserWhiteListEntry;
import net.neoforged.api.distmarker.Dist;
import net.neoforged.fml.common.Mod;
import net.neoforged.neoforge.common.NeoForge;
import net.neoforged.neoforge.event.RegisterCommandsEvent;

@Mod(value = "lisyanskops", dist = Dist.DEDICATED_SERVER)
public final class LisyanskOps {
    public LisyanskOps() {
        NeoForge.EVENT_BUS.addListener(this::registerCommands);
    }

    private void registerCommands(RegisterCommandsEvent event) {
        event.getDispatcher().register(Commands.literal("lisyanskop")
            .requires(source -> source.getEntity() == null && source.hasPermission(4))
            .then(Commands.literal("ping").executes(context -> {
                context.getSource().sendSuccess(() -> Component.literal("LISYANSK_OP 1"), false);
                return 1;
            }))
            .then(Commands.argument("uuid", UuidArgument.uuid())
                .then(Commands.argument("level", IntegerArgumentType.integer(0, 4))
                    .then(Commands.argument("name", StringArgumentType.word()).executes(context ->
                        setLevel(context.getSource(), UuidArgument.getUuid(context, "uuid"),
                            IntegerArgumentType.getInteger(context, "level"),
                            StringArgumentType.getString(context, "name")))))));
        event.getDispatcher().register(Commands.literal("lisyanskwhitelist")
            .requires(source -> source.getEntity() == null && source.hasPermission(4))
            .then(Commands.literal("ping").executes(context -> {
                context.getSource().sendSuccess(() -> Component.literal("LISYANSK_WHITELIST 1"), false);
                return 1;
            }))
            .then(Commands.argument("uuid", UuidArgument.uuid())
                .then(Commands.argument("allowed", BoolArgumentType.bool())
                    .then(Commands.argument("name", StringArgumentType.word()).executes(context ->
                        setWhitelist(context.getSource(), UuidArgument.getUuid(context, "uuid"),
                            BoolArgumentType.getBool(context, "allowed"),
                            StringArgumentType.getString(context, "name")))))));
    }

    private int setWhitelist(CommandSourceStack source, UUID id, boolean allowed, String name)
        throws CommandSyntaxException {
        if (!name.matches("[A-Za-z0-9_]{3,16}") || !source.getServer().usesAuthentication()) {
            throw new SimpleCommandExceptionType(Component.literal("Whitelist changes require online mode and a valid profile name")).create();
        }
        UserWhiteList whitelist = source.getServer().getPlayerList().getWhiteList();
        GameProfile profile = new GameProfile(id, name);
        boolean present = whitelist.isWhiteListed(profile);
        if (allowed && !present) {
            whitelist.add(new UserWhiteListEntry(profile));
        } else if (!allowed && present) {
            whitelist.remove(profile);
            source.getServer().kickUnlistedPlayers(source);
        }
        source.sendSuccess(() -> Component.literal("LISYANSK_WHITELIST " + id + " " + allowed), false);
        return 1;
    }

    private int setLevel(CommandSourceStack source, UUID id, int level, String name)
        throws CommandSyntaxException {
        if ((level != 0 && level != 2 && level != 4) || !name.matches("[A-Za-z0-9_]{3,16}")) {
            throw new SimpleCommandExceptionType(Component.literal("Invalid operator level or profile name")).create();
        }
        if (level != 0 && !source.getServer().usesAuthentication()) {
            throw new SimpleCommandExceptionType(Component.literal("Operator grants require online-mode=true")).create();
        }
        PlayerList players = source.getServer().getPlayerList();
        ServerOpList ops = players.getOps();
        GameProfile profile = new GameProfile(id, name);
        ServerOpListEntry previous = ops.get(profile);

        if (level == 0 && previous != null) {
            players.deop(profile);
            source.getServer().kickUnlistedPlayers(source);
        } else if (level != 0 && (previous == null || previous.getLevel() != level)) {
            boolean bypass = previous != null && previous.getBypassesPlayerLimit();
            ops.add(new ServerOpListEntry(profile, level, bypass));
            ServerPlayer online = players.getPlayer(id);
            if (online != null) players.sendPlayerPermissionLevel(online);
        }
        source.sendSuccess(() -> Component.literal("LISYANSK_OP " + id + " " + level), false);
        return 1;
    }
}
