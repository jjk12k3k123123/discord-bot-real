import {
  Client,
  GatewayIntentBits,
  SlashCommandBuilder,
  EmbedBuilder,
  PermissionFlagsBits,
  ChannelType,
  TextChannel,
  ChatInputCommandInteraction,
  GuildMember,
  Message,
} from "discord.js";
import { logger } from "../lib/logger";
import {
  addWarning, getWarnings, clearWarnings,
  addNote, getNotes, deleteNote, clearNotes, getTempBansForUser,
  getLinkSpamConfig, setLinkSpamConfig,
  getAntiRaidConfig, setAntiRaidConfig,
  getModlogChannel, setModlogChannel,
  getReportChannel, setReportChannel,
  nextCaseNumber,
  addTempBan, removeTempBan, getExpiredTempBans, getAllTempBans,
  setAfk, getAfk, clearAfk,
} from "./storage";

const URL_REGEX = /https?:\/\/\S+|www\.\S+\.\S+/gi;

const WORD_FILTER = [
  { word: "ban", sub: "b@n" },
  { word: "spoofer", sub: "woofer" },
  { word: "cheat", sub: "che@t" },
  { word: "hack", sub: "h@ck" },
  { word: "exploit", sub: "expl0it" },
] as const;

function checkWordFilter(content: string): { matched: boolean; corrected: string; found: string[] } {
  const lower = content.toLowerCase();
  let corrected = content;
  const found: string[] = [];
  for (const { word, sub } of WORD_FILTER) {
    if (lower.includes(word)) {
      found.push(`\`${word}\` → \`${sub}\``);
      corrected = corrected.replace(new RegExp(word, "gi"), sub);
    }
  }
  return { matched: found.length > 0, corrected, found };
}

const linkTracker = new Map<string, number[]>();

function trackLinks(guildId: string, userId: string, count: number, windowMs: number): number {
  const key = `${guildId}:${userId}`;
  const now = Date.now();
  const cutoff = now - windowMs;
  const existing = (linkTracker.get(key) ?? []).filter((t) => t > cutoff);
  const updated = [...existing, ...Array(count).fill(now)];
  linkTracker.set(key, updated);
  return updated.length;
}

function resetTracker(guildId: string, userId: string) {
  linkTracker.delete(`${guildId}:${userId}`);
}

const COLORS = {
  success: 0x00d26a,
  error: 0xff3838,
  warn: 0xff9f43,
  info: 0x54a0ff,
  neutral: 0x2c2f33,
  purple: 0xa55eea,
  pink: 0xfd79a8,
} as const;

const BOT_FOOTER = { text: "exocrumble mod • action logged", iconURL: undefined as string | undefined };

function ok(title: string, desc?: string) {
  const e = new EmbedBuilder()
    .setColor(COLORS.success)
    .setTitle(`✅  ${title}`)
    .setFooter(BOT_FOOTER);
  if (desc) e.setDescription(`> ${desc}`);
  return e;
}

function fail(title: string, desc?: string) {
  const e = new EmbedBuilder()
    .setColor(COLORS.error)
    .setTitle(`🚫  ${title}`)
    .setFooter(BOT_FOOTER);
  if (desc) e.setDescription(`> ${desc}`);
  return e;
}

function info(title: string, desc?: string) {
  const e = new EmbedBuilder()
    .setColor(COLORS.info)
    .setTitle(title)
    .setFooter(BOT_FOOTER);
  if (desc) e.setDescription(desc);
  return e;
}

function parseDuration(input: string): number | null {
  const match = input.match(/^(\d+)(s|m|h|d|w)$/i);
  if (!match) return null;
  const n = parseInt(match[1]!);
  const unit = match[2]!.toLowerCase();
  const multipliers: Record<string, number> = {
    s: 1000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
    w: 604_800_000,
  };
  return n * multipliers[unit]!;
}

function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  return `${d}d`;
}

function checkBotPerms(
  i: ChatInputCommandInteraction,
  ...perms: bigint[]
): boolean {
  const bot = i.guild?.members.me;
  if (!bot) return false;
  return bot.permissions.has(perms);
}

let botClient: Client | null = null;

async function sendModLog(guildId: string, embed: EmbedBuilder): Promise<void> {
  const channelId = getModlogChannel(guildId);
  if (!channelId || !botClient) return;
  try {
    const ch = await botClient.channels.fetch(channelId);
    if (ch && ch.isTextBased() && "send" in ch) {
      await (ch as TextChannel).send({ embeds: [embed] });
    }
  } catch { /* ignore — channel may be deleted */ }
}

function modLogEmbed(opts: {
  caseNum: number;
  action: string;
  color: number;
  targetTag: string;
  targetId: string;
  targetAvatar: string;
  moderatorTag: string;
  reason: string;
  extra?: { name: string; value: string; inline?: boolean }[];
}): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(opts.color)
    .setAuthor({ name: `${opts.action} — Case #${opts.caseNum}` })
    .setThumbnail(opts.targetAvatar)
    .addFields(
      { name: "👤 Target", value: `${opts.targetTag} (<@${opts.targetId}>)`, inline: true },
      { name: "👮 Moderator", value: opts.moderatorTag, inline: true },
      ...(opts.extra ?? []),
      { name: "📋 Reason", value: opts.reason },
    )
    .setFooter({ text: `User ID: ${opts.targetId}` })
    .setTimestamp();
}

const commandDefs = [
  new SlashCommandBuilder()
    .setName("lock")
    .setDescription("Lock a channel so members cannot send messages")
    .addChannelOption((o) =>
      o
        .setName("channel")
        .setDescription("Channel to lock (default: current)")
        .addChannelTypes(ChannelType.GuildText),
    )
    .addStringOption((o) =>
      o.setName("reason").setDescription("Reason for locking"),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),

  new SlashCommandBuilder()
    .setName("unlock")
    .setDescription("Unlock a previously locked channel")
    .addChannelOption((o) =>
      o
        .setName("channel")
        .setDescription("Channel to unlock (default: current)")
        .addChannelTypes(ChannelType.GuildText),
    )
    .addStringOption((o) =>
      o.setName("reason").setDescription("Reason for unlocking"),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),

  new SlashCommandBuilder()
    .setName("mute")
    .setDescription("Timeout (mute) a member")
    .addUserOption((o) =>
      o.setName("user").setDescription("Member to mute").setRequired(true),
    )
    .addStringOption((o) =>
      o
        .setName("duration")
        .setDescription("Duration: 10s / 5m / 2h / 1d / 1w (max 28d)")
        .setRequired(true),
    )
    .addStringOption((o) => o.setName("reason").setDescription("Reason"))
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),

  new SlashCommandBuilder()
    .setName("unmute")
    .setDescription("Remove a timeout from a member")
    .addUserOption((o) =>
      o.setName("user").setDescription("Member to unmute").setRequired(true),
    )
    .addStringOption((o) => o.setName("reason").setDescription("Reason"))
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),

  new SlashCommandBuilder()
    .setName("kick")
    .setDescription("Kick a member from the server")
    .addUserOption((o) =>
      o.setName("user").setDescription("Member to kick").setRequired(true),
    )
    .addStringOption((o) => o.setName("reason").setDescription("Reason"))
    .setDefaultMemberPermissions(PermissionFlagsBits.KickMembers),

  new SlashCommandBuilder()
    .setName("ban")
    .setDescription("Ban a user from the server")
    .addUserOption((o) =>
      o.setName("user").setDescription("User to ban").setRequired(true),
    )
    .addStringOption((o) => o.setName("reason").setDescription("Reason"))
    .addIntegerOption((o) =>
      o
        .setName("delete_days")
        .setDescription("Days of messages to delete (0–7)")
        .setMinValue(0)
        .setMaxValue(7),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers),

  new SlashCommandBuilder()
    .setName("unban")
    .setDescription("Unban a user by their ID")
    .addStringOption((o) =>
      o.setName("user_id").setDescription("User ID to unban").setRequired(true),
    )
    .addStringOption((o) => o.setName("reason").setDescription("Reason"))
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers),

  new SlashCommandBuilder()
    .setName("purge")
    .setDescription("Bulk-delete messages in a channel")
    .addIntegerOption((o) =>
      o
        .setName("amount")
        .setDescription("Number of messages to delete (1–100)")
        .setRequired(true)
        .setMinValue(1)
        .setMaxValue(100),
    )
    .addUserOption((o) =>
      o.setName("user").setDescription("Only delete messages from this user"),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),

  new SlashCommandBuilder()
    .setName("warn")
    .setDescription("Issue a warning to a member")
    .addUserOption((o) =>
      o.setName("user").setDescription("Member to warn").setRequired(true),
    )
    .addStringOption((o) =>
      o.setName("reason").setDescription("Reason").setRequired(true),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),

  new SlashCommandBuilder()
    .setName("warnings")
    .setDescription("View all warnings for a member")
    .addUserOption((o) =>
      o
        .setName("user")
        .setDescription("Member to check")
        .setRequired(true),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),

  new SlashCommandBuilder()
    .setName("clearwarns")
    .setDescription("Clear all warnings for a member")
    .addUserOption((o) =>
      o
        .setName("user")
        .setDescription("Member to clear warnings for")
        .setRequired(true),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),

  new SlashCommandBuilder()
    .setName("slowmode")
    .setDescription("Set slowmode for a channel")
    .addIntegerOption((o) =>
      o
        .setName("seconds")
        .setDescription("Seconds between messages (0 to disable, max 21600)")
        .setRequired(true)
        .setMinValue(0)
        .setMaxValue(21600),
    )
    .addChannelOption((o) =>
      o
        .setName("channel")
        .setDescription("Channel (default: current)")
        .addChannelTypes(ChannelType.GuildText),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),

  new SlashCommandBuilder()
    .setName("say")
    .setDescription("Send a message as the bot")
    .addStringOption((o) =>
      o.setName("message").setDescription("Message to send").setRequired(true),
    )
    .addChannelOption((o) =>
      o
        .setName("channel")
        .setDescription("Channel to send to (default: current)")
        .addChannelTypes(ChannelType.GuildText),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),

  new SlashCommandBuilder()
    .setName("userinfo")
    .setDescription("Show info about a user")
    .addUserOption((o) =>
      o.setName("user").setDescription("User to look up (default: you)"),
    ),

  new SlashCommandBuilder()
    .setName("serverinfo")
    .setDescription("Show information about this server"),

  new SlashCommandBuilder()
    .setName("help")
    .setDescription("List all available commands"),

  new SlashCommandBuilder()
    .setName("mywarnings")
    .setDescription("Check your own warnings in this server"),

  new SlashCommandBuilder()
    .setName("linkspam")
    .setDescription("Configure automatic link-spam banning")
    .addBooleanOption((o) =>
      o.setName("enabled").setDescription("Enable or disable link-spam auto-ban").setRequired(true),
    )
    .addIntegerOption((o) =>
      o
        .setName("threshold")
        .setDescription("Number of links in the window before auto-ban (default 5)")
        .setMinValue(1)
        .setMaxValue(50),
    )
    .addIntegerOption((o) =>
      o
        .setName("window")
        .setDescription("Sliding time window in seconds (default 10)")
        .setMinValue(1)
        .setMaxValue(60),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("modlog")
    .setDescription("Configure the mod-log channel")
    .addSubcommand((s) =>
      s.setName("set").setDescription("Set the mod-log channel")
        .addChannelOption((o) =>
          o.setName("channel").setDescription("Channel to post mod logs in").setRequired(true)
            .addChannelTypes(ChannelType.GuildText)
        )
    )
    .addSubcommand((s) => s.setName("off").setDescription("Disable the mod-log"))
    .addSubcommand((s) => s.setName("status").setDescription("Show current mod-log channel"))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  new SlashCommandBuilder()
    .setName("tempban")
    .setDescription("Temporarily ban a user — auto-unbans after duration")
    .addUserOption((o) => o.setName("user").setDescription("User to tempban").setRequired(true))
    .addStringOption((o) => o.setName("duration").setDescription("Duration: 10m / 2h / 7d (max 365d)").setRequired(true))
    .addStringOption((o) => o.setName("reason").setDescription("Reason"))
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers),

  new SlashCommandBuilder()
    .setName("note")
    .setDescription("Add a private staff note on a user")
    .addUserOption((o) => o.setName("user").setDescription("User to note").setRequired(true))
    .addStringOption((o) => o.setName("text").setDescription("Note text").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),

  new SlashCommandBuilder()
    .setName("notes")
    .setDescription("View staff notes for a user")
    .addUserOption((o) => o.setName("user").setDescription("User to view notes for").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),

  new SlashCommandBuilder()
    .setName("avatar")
    .setDescription("Get a user's full-size avatar")
    .addUserOption((o) => o.setName("user").setDescription("User (default: you)")),

  new SlashCommandBuilder()
    .setName("ping")
    .setDescription("Check the bot's latency"),

  new SlashCommandBuilder()
    .setName("poll")
    .setDescription("Create a poll with emoji reaction voting")
    .addStringOption((o) => o.setName("question").setDescription("Poll question").setRequired(true))
    .addStringOption((o) => o.setName("option1").setDescription("Option 1").setRequired(true))
    .addStringOption((o) => o.setName("option2").setDescription("Option 2").setRequired(true))
    .addStringOption((o) => o.setName("option3").setDescription("Option 3 (optional)"))
    .addStringOption((o) => o.setName("option4").setDescription("Option 4 (optional)"))
    .addStringOption((o) => o.setName("option5").setDescription("Option 5 (optional)")),

  new SlashCommandBuilder()
    .setName("report")
    .setDescription("Report a user to the moderators")
    .addUserOption((o) => o.setName("user").setDescription("User to report").setRequired(true))
    .addStringOption((o) => o.setName("reason").setDescription("Reason for the report").setRequired(true)),

  new SlashCommandBuilder()
    .setName("afk")
    .setDescription("Set yourself as AFK — bot will notify when you're mentioned")
    .addStringOption((o) => o.setName("reason").setDescription("AFK reason (optional)")),

  // ─── Fun / anyone ─────────────────────────────────────────────────────────
  new SlashCommandBuilder()
    .setName("8ball")
    .setDescription("Ask the magic 8-ball a question")
    .addStringOption((o) => o.setName("question").setDescription("Your question").setRequired(true)),

  new SlashCommandBuilder()
    .setName("roll")
    .setDescription("Roll a die")
    .addIntegerOption((o) =>
      o.setName("sides").setDescription("Number of sides (default 6, max 1000)").setMinValue(2).setMaxValue(1000),
    ),

  new SlashCommandBuilder()
    .setName("choose")
    .setDescription("Pick a random option from a list")
    .addStringOption((o) =>
      o.setName("options").setDescription("Options separated by | (e.g. pizza | sushi | tacos)").setRequired(true),
    ),

  new SlashCommandBuilder()
    .setName("coinflip")
    .setDescription("Flip a coin — heads or tails"),

  new SlashCommandBuilder()
    .setName("roleinfo")
    .setDescription("Show info about a role")
    .addRoleOption((o) => o.setName("role").setDescription("Role to inspect").setRequired(true)),

  new SlashCommandBuilder()
    .setName("botinfo")
    .setDescription("Show stats and info about this bot"),

  new SlashCommandBuilder()
    .setName("channelinfo")
    .setDescription("Show info about a channel")
    .addChannelOption((o) =>
      o.setName("channel").setDescription("Channel (default: current)").addChannelTypes(ChannelType.GuildText),
    ),

  // ─── Mod / owner ──────────────────────────────────────────────────────────
  new SlashCommandBuilder()
    .setName("rolegive")
    .setDescription("Give a role to a member")
    .addUserOption((o) => o.setName("user").setDescription("Member").setRequired(true))
    .addRoleOption((o) => o.setName("role").setDescription("Role to give").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles),

  new SlashCommandBuilder()
    .setName("roleremove")
    .setDescription("Remove a role from a member")
    .addUserOption((o) => o.setName("user").setDescription("Member").setRequired(true))
    .addRoleOption((o) => o.setName("role").setDescription("Role to remove").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles),

  new SlashCommandBuilder()
    .setName("nickname")
    .setDescription("Set or clear a member's nickname")
    .addUserOption((o) => o.setName("user").setDescription("Member").setRequired(true))
    .addStringOption((o) => o.setName("name").setDescription("New nickname (leave blank to clear)"))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageNicknames),

  new SlashCommandBuilder()
    .setName("announce")
    .setDescription("Post a custom announcement embed")
    .addStringOption((o) => o.setName("title").setDescription("Announcement title").setRequired(true))
    .addStringOption((o) => o.setName("message").setDescription("Announcement body").setRequired(true))
    .addChannelOption((o) =>
      o.setName("channel").setDescription("Channel to post in (default: current)").addChannelTypes(ChannelType.GuildText),
    )
    .addBooleanOption((o) => o.setName("ping").setDescription("Ping @everyone? (default false)"))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),

  new SlashCommandBuilder()
    .setName("history")
    .setDescription("Show full mod history for a user")
    .addUserOption((o) => o.setName("user").setDescription("User to look up").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),

  new SlashCommandBuilder()
    .setName("antiraid")
    .setDescription("Configure anti-raid auto-kick/ban for new accounts")
    .addSubcommand((s) =>
      s.setName("on").setDescription("Enable anti-raid")
        .addIntegerOption((o) =>
          o.setName("min_age_days").setDescription("Minimum account age in days (default 7)").setMinValue(1).setMaxValue(365),
        )
        .addStringOption((o) =>
          o.setName("action").setDescription("Action: kick or ban (default kick)")
            .addChoices({ name: "Kick", value: "kick" }, { name: "Ban", value: "ban" }),
        ),
    )
    .addSubcommand((s) => s.setName("off").setDescription("Disable anti-raid"))
    .addSubcommand((s) => s.setName("status").setDescription("Show current anti-raid settings"))
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("clearnotes")
    .setDescription("Clear all staff notes for a user")
    .addUserOption((o) => o.setName("user").setDescription("User to clear notes for").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),
];

async function handleLock(i: ChatInputCommandInteraction) {
  if (!checkBotPerms(i, PermissionFlagsBits.ManageChannels)) {
    return i.reply({
      embeds: [fail("Missing Permissions", "I need **Manage Channels** to lock channels.")],
      ephemeral: true,
    });
  }
  const channel = (i.options.getChannel("channel") ?? i.channel) as TextChannel;
  const reason = i.options.getString("reason") ?? "No reason provided";
  const everyone = i.guild!.roles.everyone;
  await channel.permissionOverwrites.edit(everyone, {
    SendMessages: false,
    SendMessagesInThreads: false,
    AddReactions: false,
  });
  return i.reply({
    embeds: [
      new EmbedBuilder()
        .setColor(COLORS.error)
        .setTitle(`🔒 Channel Locked`)
        .addFields(
          { name: "Channel", value: `${channel}`, inline: true },
          { name: "Moderator", value: `${i.user}`, inline: true },
          { name: "Reason", value: reason, inline: false },
        )
        .setTimestamp(),
    ],
  });
}

async function handleUnlock(i: ChatInputCommandInteraction) {
  if (!checkBotPerms(i, PermissionFlagsBits.ManageChannels)) {
    return i.reply({
      embeds: [fail("Missing Permissions", "I need **Manage Channels** to unlock channels.")],
      ephemeral: true,
    });
  }
  const channel = (i.options.getChannel("channel") ?? i.channel) as TextChannel;
  const reason = i.options.getString("reason") ?? "No reason provided";
  const everyone = i.guild!.roles.everyone;
  await channel.permissionOverwrites.edit(everyone, {
    SendMessages: null,
    SendMessagesInThreads: null,
    AddReactions: null,
  });
  return i.reply({
    embeds: [
      new EmbedBuilder()
        .setColor(COLORS.success)
        .setTitle(`🔓 Channel Unlocked`)
        .addFields(
          { name: "Channel", value: `${channel}`, inline: true },
          { name: "Moderator", value: `${i.user}`, inline: true },
          { name: "Reason", value: reason, inline: false },
        )
        .setTimestamp(),
    ],
  });
}

async function handleMute(i: ChatInputCommandInteraction) {
  const target = i.options.getMember("user") as GuildMember | null;
  if (!target) {
    return i.reply({ embeds: [fail("User not found")], ephemeral: true });
  }
  const durationStr = i.options.getString("duration", true);
  const reason = i.options.getString("reason") ?? "No reason provided";
  const ms = parseDuration(durationStr);
  if (!ms) {
    return i.reply({
      embeds: [fail("Invalid duration", "Use formats like `10s`, `5m`, `2h`, `1d`, `1w`.")],
      ephemeral: true,
    });
  }
  if (ms > 2_419_200_000) {
    return i.reply({
      embeds: [fail("Duration too long", "Maximum timeout is 28 days.")],
      ephemeral: true,
    });
  }
  if (!target.moderatable) {
    return i.reply({
      embeds: [fail("Cannot mute", "I don't have permission to timeout this user.")],
      ephemeral: true,
    });
  }
  await target.timeout(ms, reason);
  const muteCase = nextCaseNumber(i.guildId!);
  void sendModLog(i.guildId!, modLogEmbed({ caseNum: muteCase, action: "🔇 MUTE", color: COLORS.warn, targetTag: target.user.tag, targetId: target.user.id, targetAvatar: target.user.displayAvatarURL({ size: 128 }), moderatorTag: i.user.tag, reason, extra: [{ name: "⏱ Duration", value: formatDuration(ms), inline: true }] }));
  try {
    await target.send({
      embeds: [
        new EmbedBuilder()
          .setColor(COLORS.warn)
          .setTitle(`🔇 You have been muted in ${i.guild!.name}`)
          .addFields(
            { name: "⏱ Duration", value: formatDuration(ms), inline: true },
            { name: "👮 Moderator", value: i.user.tag, inline: true },
            { name: "📋 Reason", value: reason, inline: false },
          )
          .setTimestamp(),
      ],
    });
  } catch {
    /* DMs disabled */
  }
  return i.reply({
    embeds: [
      new EmbedBuilder()
        .setColor(COLORS.warn)
        .setTitle("🔇 Member Muted")
        .setThumbnail(target.user.displayAvatarURL({ size: 128 }))
        .addFields(
          { name: "👤 User", value: `${target.user.tag}`, inline: true },
          { name: "⏱ Duration", value: formatDuration(ms), inline: true },
          { name: "👮 Moderator", value: `${i.user}`, inline: true },
          { name: "📋 Reason", value: reason, inline: false },
        )
        .setFooter({ text: `Case #${muteCase}` })
        .setTimestamp(),
    ],
  });
}

async function handleUnmute(i: ChatInputCommandInteraction) {
  const target = i.options.getMember("user") as GuildMember | null;
  if (!target) {
    return i.reply({ embeds: [fail("User not found")], ephemeral: true });
  }
  const reason = i.options.getString("reason") ?? "No reason provided";
  if (!target.isCommunicationDisabled()) {
    return i.reply({
      embeds: [fail("Not muted", "This user does not have an active timeout.")],
      ephemeral: true,
    });
  }
  await target.timeout(null, reason);
  const unmuteCase = nextCaseNumber(i.guildId!);
  void sendModLog(i.guildId!, modLogEmbed({ caseNum: unmuteCase, action: "🔊 UNMUTE", color: COLORS.success, targetTag: target.user.tag, targetId: target.user.id, targetAvatar: target.user.displayAvatarURL({ size: 128 }), moderatorTag: i.user.tag, reason }));
  try {
    await target.send({
      embeds: [
        new EmbedBuilder()
          .setColor(COLORS.success)
          .setTitle(`🔊 Your mute in ${i.guild!.name} has been lifted`)
          .addFields(
            { name: "👮 Moderator", value: i.user.tag, inline: true },
            { name: "📋 Reason", value: reason, inline: false },
          )
          .setTimestamp(),
      ],
    });
  } catch {
    /* DMs disabled */
  }
  return i.reply({
    embeds: [
      new EmbedBuilder()
        .setColor(COLORS.success)
        .setTitle("🔊 Member Unmuted")
        .setThumbnail(target.user.displayAvatarURL({ size: 128 }))
        .addFields(
          { name: "👤 User", value: target.user.tag, inline: true },
          { name: "👮 Moderator", value: `${i.user}`, inline: true },
          { name: "📋 Reason", value: reason, inline: false },
        )
        .setFooter({ text: `Case #${unmuteCase}` })
        .setTimestamp(),
    ],
  });
}

async function handleKick(i: ChatInputCommandInteraction) {
  const target = i.options.getMember("user") as GuildMember | null;
  if (!target) {
    return i.reply({ embeds: [fail("User not found")], ephemeral: true });
  }
  const reason = i.options.getString("reason") ?? "No reason provided";
  if (!target.kickable) {
    return i.reply({
      embeds: [fail("Cannot kick", "I don't have permission to kick this user.")],
      ephemeral: true,
    });
  }
  try {
    await target.send({
      embeds: [
        new EmbedBuilder()
          .setColor(COLORS.error)
          .setTitle(`👢 You have been kicked from ${i.guild!.name}`)
          .addFields(
            { name: "👮 Moderator", value: i.user.tag, inline: true },
            { name: "📋 Reason", value: reason, inline: false },
          )
          .setTimestamp(),
      ],
    });
  } catch {
    /* DMs disabled */
  }
  await target.kick(reason);
  const kickCase = nextCaseNumber(i.guildId!);
  void sendModLog(i.guildId!, modLogEmbed({ caseNum: kickCase, action: "👢 KICK", color: COLORS.warn, targetTag: target.user.tag, targetId: target.user.id, targetAvatar: target.user.displayAvatarURL({ size: 128 }), moderatorTag: i.user.tag, reason }));
  return i.reply({
    embeds: [
      new EmbedBuilder()
        .setColor(COLORS.warn)
        .setTitle("👢 Member Kicked")
        .setThumbnail(target.user.displayAvatarURL({ size: 128 }))
        .addFields(
          { name: "👤 User", value: target.user.tag, inline: true },
          { name: "👮 Moderator", value: `${i.user}`, inline: true },
          { name: "📋 Reason", value: reason, inline: false },
        )
        .setFooter({ text: `Case #${kickCase}` })
        .setTimestamp(),
    ],
  });
}

async function handleBan(i: ChatInputCommandInteraction) {
  const target = i.options.getMember("user") as GuildMember | null;
  const targetUser = i.options.getUser("user", true);
  const reason = i.options.getString("reason") ?? "No reason provided";
  const deleteMessageSeconds = (i.options.getInteger("delete_days") ?? 0) * 86400;

  if (target && !target.bannable) {
    return i.reply({
      embeds: [fail("Cannot ban", "I don't have permission to ban this user.")],
      ephemeral: true,
    });
  }
  if (target) {
    try {
      await target.send({
        embeds: [
          new EmbedBuilder()
            .setColor(COLORS.error)
            .setTitle(`🔨 You have been banned from ${i.guild!.name}`)
            .addFields(
              { name: "👮 Moderator", value: i.user.tag, inline: true },
              { name: "📋 Reason", value: reason, inline: false },
            )
            .setTimestamp(),
        ],
      });
    } catch {
      /* DMs disabled */
    }
  }
  await i.guild!.members.ban(targetUser, { reason, deleteMessageSeconds });
  const banCase = nextCaseNumber(i.guildId!);
  void sendModLog(i.guildId!, modLogEmbed({ caseNum: banCase, action: "🔨 BAN", color: COLORS.error, targetTag: targetUser.tag, targetId: targetUser.id, targetAvatar: targetUser.displayAvatarURL({ size: 128 }), moderatorTag: i.user.tag, reason }));
  return i.reply({
    embeds: [
      new EmbedBuilder()
        .setColor(COLORS.error)
        .setTitle("🔨 Member Banned")
        .setThumbnail(targetUser.displayAvatarURL({ size: 128 }))
        .addFields(
          { name: "👤 User", value: targetUser.tag, inline: true },
          { name: "👮 Moderator", value: `${i.user}`, inline: true },
          { name: "📋 Reason", value: reason, inline: false },
        )
        .setFooter({ text: `Case #${banCase}` })
        .setTimestamp(),
    ],
  });
}

async function handleUnban(i: ChatInputCommandInteraction) {
  const userId = i.options.getString("user_id", true).trim();
  const reason = i.options.getString("reason") ?? "No reason provided";
  try {
    await i.guild!.members.unban(userId, reason);
    return i.reply({
      embeds: [ok("User unbanned", `**ID:** ${userId}\n**Reason:** ${reason}`)],
    });
  } catch {
    return i.reply({
      embeds: [fail("Unban failed", "User not found in ban list or invalid ID.")],
      ephemeral: true,
    });
  }
}

async function handlePurge(i: ChatInputCommandInteraction) {
  if (!checkBotPerms(i, PermissionFlagsBits.ManageMessages)) {
    return i.reply({
      embeds: [fail("Missing Permissions", "I need **Manage Messages** to delete messages.")],
      ephemeral: true,
    });
  }
  const amount = i.options.getInteger("amount", true);
  const filterUser = i.options.getUser("user");
  const channel = i.channel as TextChannel;

  await i.deferReply({ ephemeral: true });

  let fetched = await channel.messages.fetch({ limit: 100 });

  if (filterUser) {
    fetched = fetched.filter((m) => m.author.id === filterUser.id);
  }

  const toDelete = fetched.first(amount);
  const twoWeeksAgo = Date.now() - 14 * 24 * 60 * 60 * 1000;
  const deletable = toDelete.filter((m) => m.createdTimestamp > twoWeeksAgo);

  if (deletable.length === 0) {
    return i.editReply({
      embeds: [fail("No messages", "No messages found to delete (messages older than 14 days cannot be bulk-deleted).")],
    });
  }

  await channel.bulkDelete(deletable, true);
  return i.editReply({
    embeds: [
      new EmbedBuilder()
        .setColor(COLORS.success)
        .setTitle("🗑️ Messages Purged")
        .addFields(
          { name: "🔢 Deleted", value: `${deletable.length} message${deletable.length === 1 ? "" : "s"}`, inline: true },
          { name: "📍 Channel", value: `${channel}`, inline: true },
          ...(filterUser ? [{ name: "👤 Filtered to", value: filterUser.tag, inline: true }] : []),
        )
        .setTimestamp(),
    ],
  });
}

async function handleWarn(i: ChatInputCommandInteraction) {
  const target = i.options.getUser("user", true);
  const reason = i.options.getString("reason", true);
  const member = i.options.getMember("user") as GuildMember | null;

  const warning = addWarning(target.id, i.guildId!, i.user.id, reason);
  const total = getWarnings(target.id, i.guildId!).length;
  const warnCase = nextCaseNumber(i.guildId!);
  void sendModLog(i.guildId!, modLogEmbed({ caseNum: warnCase, action: "⚠️ WARN", color: COLORS.warn, targetTag: target.tag, targetId: target.id, targetAvatar: target.displayAvatarURL({ size: 128 }), moderatorTag: i.user.tag, reason, extra: [{ name: "🔢 Warning #", value: `${total}`, inline: true }] }));

  if (member) {
    try {
      await member.send({
        embeds: [
          new EmbedBuilder()
            .setColor(COLORS.warn)
            .setTitle(`⚠️ Warning received in ${i.guild!.name}`)
            .addFields(
              { name: "Reason", value: reason },
              { name: "Total Warnings", value: `${total}`, inline: true },
              { name: "Warning ID", value: warning.id, inline: true },
            ),
        ],
      });
    } catch {
      /* DMs disabled */
    }
  }

  return i.reply({
    embeds: [
      new EmbedBuilder()
        .setColor(COLORS.warn)
        .setTitle("⚠️ Member Warned")
        .setThumbnail(target.displayAvatarURL({ size: 128 }))
        .addFields(
          { name: "👤 User", value: target.tag, inline: true },
          { name: "🔢 Total Warnings", value: `${total}`, inline: true },
          { name: "👮 Moderator", value: `${i.user}`, inline: true },
          { name: "📋 Reason", value: reason, inline: false },
        )
        .setFooter({ text: `Warning ID: ${warning.id}` })
        .setTimestamp(),
    ],
  });
}

async function handleWarnings(i: ChatInputCommandInteraction) {
  const target = i.options.getUser("user", true);
  const list = getWarnings(target.id, i.guildId!);

  if (list.length === 0) {
    return i.reply({
      embeds: [info(`Warnings for ${target.tag}`, "No warnings on record.")],
    });
  }

  const lines = list
    .slice(-10)
    .reverse()
    .map((w, idx) => {
      const date = new Date(w.timestamp).toLocaleDateString();
      return `**${idx + 1}.** ${w.reason} — <@${w.moderatorId}> • ${date}\n\`ID: ${w.id}\``;
    })
    .join("\n\n");

  return i.reply({
    embeds: [
      new EmbedBuilder()
        .setColor(COLORS.warn)
        .setTitle(`⚠️ Warnings for ${target.tag}`)
        .setDescription(lines)
        .setFooter({ text: `Total: ${list.length} warning${list.length === 1 ? "" : "s"}` }),
    ],
  });
}

async function handleClearwarns(i: ChatInputCommandInteraction) {
  const target = i.options.getUser("user", true);
  const count = clearWarnings(target.id, i.guildId!);
  return i.reply({
    embeds: [
      ok(
        "Warnings cleared",
        count > 0
          ? `Cleared **${count}** warning${count === 1 ? "" : "s"} for ${target}.`
          : `${target} had no warnings to clear.`,
      ),
    ],
  });
}

async function handleSlowmode(i: ChatInputCommandInteraction) {
  if (!checkBotPerms(i, PermissionFlagsBits.ManageChannels)) {
    return i.reply({
      embeds: [fail("Missing Permissions", "I need **Manage Channels** to set slowmode.")],
      ephemeral: true,
    });
  }
  const seconds = i.options.getInteger("seconds", true);
  const channel = (i.options.getChannel("channel") ?? i.channel) as TextChannel;
  await channel.setRateLimitPerUser(seconds);
  const desc =
    seconds === 0
      ? `Slowmode disabled in ${channel}.`
      : `Slowmode set to **${seconds}s** in ${channel}.`;
  return i.reply({ embeds: [ok("Slowmode updated", desc)] });
}

async function handleSay(i: ChatInputCommandInteraction) {
  const message = i.options.getString("message", true);
  const channel = (i.options.getChannel("channel") ?? i.channel) as TextChannel;
  try {
    await channel.send(message);
    return i.reply({ embeds: [ok("Message sent")], ephemeral: true });
  } catch {
    return i.reply({
      embeds: [fail("Send failed", "I don't have permission to send messages in that channel.")],
      ephemeral: true,
    });
  }
}

async function handleUserinfo(i: ChatInputCommandInteraction) {
  const targetUser = i.options.getUser("user") ?? i.user;
  const member = i.guild?.members.cache.get(targetUser.id);

  const embed = new EmbedBuilder()
    .setColor(COLORS.info)
    .setTitle(`${targetUser.username}`)
    .setThumbnail(targetUser.displayAvatarURL({ size: 256 }))
    .addFields(
      { name: "User ID", value: targetUser.id, inline: true },
      { name: "Bot", value: targetUser.bot ? "Yes" : "No", inline: true },
      {
        name: "Account created",
        value: `<t:${Math.floor(targetUser.createdTimestamp / 1000)}:R>`,
        inline: true,
      },
    );

  if (member) {
    embed.addFields(
      {
        name: "Joined server",
        value: member.joinedTimestamp
          ? `<t:${Math.floor(member.joinedTimestamp / 1000)}:R>`
          : "Unknown",
        inline: true,
      },
      {
        name: "Nickname",
        value: member.nickname ?? "None",
        inline: true,
      },
      {
        name: `Roles (${member.roles.cache.size - 1})`,
        value:
          member.roles.cache
            .filter((r) => r.id !== i.guildId)
            .map((r) => r.toString())
            .slice(0, 10)
            .join(", ") || "None",
      },
    );
    if (member.communicationDisabledUntil) {
      embed.addFields({
        name: "Muted until",
        value: `<t:${Math.floor(member.communicationDisabledUntilTimestamp! / 1000)}:R>`,
        inline: true,
      });
    }
  }

  return i.reply({ embeds: [embed] });
}

async function handleServerinfo(i: ChatInputCommandInteraction) {
  const guild = i.guild!;
  await guild.fetch();

  const embed = new EmbedBuilder()
    .setColor(COLORS.info)
    .setTitle(guild.name)
    .setThumbnail(guild.iconURL({ size: 256 }))
    .addFields(
      { name: "Server ID", value: guild.id, inline: true },
      { name: "Owner", value: `<@${guild.ownerId}>`, inline: true },
      {
        name: "Created",
        value: `<t:${Math.floor(guild.createdTimestamp / 1000)}:R>`,
        inline: true,
      },
      { name: "Members", value: `${guild.memberCount}`, inline: true },
      { name: "Channels", value: `${guild.channels.cache.size}`, inline: true },
      { name: "Roles", value: `${guild.roles.cache.size}`, inline: true },
      {
        name: "Boost Level",
        value: `Level ${guild.premiumTier} (${guild.premiumSubscriptionCount ?? 0} boosts)`,
        inline: true,
      },
      {
        name: "Verification",
        value: ["None", "Low", "Medium", "High", "Very High"][guild.verificationLevel] ?? "Unknown",
        inline: true,
      },
    );

  return i.reply({ embeds: [embed] });
}

async function handleMywarnings(i: ChatInputCommandInteraction) {
  const list = getWarnings(i.user.id, i.guildId!);

  if (list.length === 0) {
    return i.reply({
      embeds: [info("Your Warnings", "You have no warnings on record. Keep it up! ✅")],
      ephemeral: true,
    });
  }

  const lines = list
    .slice(-10)
    .reverse()
    .map((w, idx) => {
      const date = new Date(w.timestamp).toLocaleDateString();
      return `**${idx + 1}.** ${w.reason} — ${date}`;
    })
    .join("\n\n");

  return i.reply({
    embeds: [
      new EmbedBuilder()
        .setColor(COLORS.warn)
        .setTitle("⚠️ Your Warnings")
        .setDescription(lines)
        .setFooter({ text: `Total: ${list.length} warning${list.length === 1 ? "" : "s"}` }),
    ],
    ephemeral: true,
  });
}

async function handleLinkspam(i: ChatInputCommandInteraction) {
  const enabled = i.options.getBoolean("enabled", true);
  const threshold = i.options.getInteger("threshold") ?? undefined;
  const windowSeconds = i.options.getInteger("window") ?? undefined;

  const cfg = setLinkSpamConfig(i.guildId!, {
    enabled,
    ...(threshold !== undefined && { threshold }),
    ...(windowSeconds !== undefined && { windowSeconds }),
  });

  const status = cfg.enabled ? "🟢 Enabled" : "🔴 Disabled";
  return i.reply({
    embeds: [
      new EmbedBuilder()
        .setColor(cfg.enabled ? COLORS.success : COLORS.error)
        .setTitle("Link-Spam Auto-Ban")
        .addFields(
          { name: "Status", value: status, inline: true },
          { name: "Threshold", value: `${cfg.threshold} links`, inline: true },
          { name: "Window", value: `${cfg.windowSeconds}s`, inline: true },
        )
        .setDescription(
          cfg.enabled
            ? `Members who send **${cfg.threshold}+ links** within **${cfg.windowSeconds} seconds** will be automatically banned.`
            : "Link-spam detection is currently disabled.",
        ),
    ],
  });
}

async function handleModlog(i: ChatInputCommandInteraction) {
  const sub = i.options.getSubcommand();
  if (sub === "set") {
    const ch = i.options.getChannel("channel", true) as TextChannel;
    setModlogChannel(i.guildId!, ch.id);
    return i.reply({ embeds: [ok("Mod-Log Set", `All mod actions will now be logged in ${ch}.`)], ephemeral: true });
  }
  if (sub === "off") {
    setModlogChannel(i.guildId!, null);
    return i.reply({ embeds: [ok("Mod-Log Disabled", "No longer logging mod actions.")], ephemeral: true });
  }
  // status
  const channelId = getModlogChannel(i.guildId!);
  if (!channelId) return i.reply({ embeds: [info("Mod-Log Status", "Mod-log is **disabled**. Use `/modlog set` to enable it.")], ephemeral: true });
  return i.reply({ embeds: [info("Mod-Log Status", `Currently logging to <#${channelId}>.`)], ephemeral: true });
}

async function handleTempban(i: ChatInputCommandInteraction) {
  const targetUser = i.options.getUser("user", true);
  const target = i.options.getMember("user") as GuildMember | null;
  const durationStr = i.options.getString("duration", true);
  const reason = i.options.getString("reason") ?? "No reason provided";
  const ms = parseDuration(durationStr);
  if (!ms || ms < 60_000) return i.reply({ embeds: [fail("Invalid duration", "Minimum duration is 1 minute.")], ephemeral: true });
  if (ms > 365 * 24 * 60 * 60 * 1000) return i.reply({ embeds: [fail("Too long", "Maximum temp-ban duration is 365 days.")], ephemeral: true });
  if (target && !target.bannable) return i.reply({ embeds: [fail("Cannot ban", "I don't have permission to ban this user.")], ephemeral: true });
  if (target) {
    try {
      await target.send({ embeds: [new EmbedBuilder().setColor(COLORS.error).setTitle(`🔨 Temporarily Banned from ${i.guild!.name}`).addFields({ name: "⏱ Duration", value: formatDuration(ms), inline: true }, { name: "👮 Moderator", value: i.user.tag, inline: true }, { name: "📋 Reason", value: reason }).setTimestamp()] });
    } catch { /* DMs off */ }
  }
  const expiresAt = Date.now() + ms;
  await i.guild!.members.ban(targetUser, { reason: `[TempBan ${formatDuration(ms)}] ${reason}`, deleteMessageSeconds: 0 });
  addTempBan({ userId: targetUser.id, guildId: i.guildId!, reason, expiresAt, bannedBy: i.user.id });
  const caseNum = nextCaseNumber(i.guildId!);
  void sendModLog(i.guildId!, modLogEmbed({ caseNum, action: "🔨 TEMPBAN", color: COLORS.error, targetTag: targetUser.tag, targetId: targetUser.id, targetAvatar: targetUser.displayAvatarURL({ size: 128 }), moderatorTag: i.user.tag, reason, extra: [{ name: "⏱ Duration", value: formatDuration(ms), inline: true }, { name: "⏰ Expires", value: `<t:${Math.floor(expiresAt / 1000)}:R>`, inline: true }] }));
  return i.reply({ embeds: [new EmbedBuilder().setColor(COLORS.error).setTitle("🔨 Member Temp-Banned").setThumbnail(targetUser.displayAvatarURL({ size: 128 })).addFields({ name: "👤 User", value: targetUser.tag, inline: true }, { name: "⏱ Duration", value: formatDuration(ms), inline: true }, { name: "⏰ Expires", value: `<t:${Math.floor(expiresAt / 1000)}:R>`, inline: true }, { name: "👮 Moderator", value: `${i.user}`, inline: true }, { name: "📋 Reason", value: reason }).setFooter({ text: `Case #${caseNum}` }).setTimestamp()] });
}

async function handleNote(i: ChatInputCommandInteraction) {
  const target = i.options.getUser("user", true);
  const text = i.options.getString("text", true);
  const note = addNote(target.id, i.guildId!, i.user.id, text);
  const total = getNotes(target.id, i.guildId!).length;
  return i.reply({ embeds: [ok("Note Added", `**User:** ${target.tag}\n**Note:** ${text}`).addFields({ name: "🔢 Total notes", value: `${total}`, inline: true }).setFooter({ text: `Note ID: ${note.id}` })], ephemeral: true });
}

async function handleNotes(i: ChatInputCommandInteraction) {
  const target = i.options.getUser("user", true);
  const list = getNotes(target.id, i.guildId!);
  if (list.length === 0) return i.reply({ embeds: [info(`Notes for ${target.tag}`, "No staff notes on record.")], ephemeral: true });
  const lines = list.slice(-15).reverse().map((n, idx) => `**${idx + 1}.** ${n.text}\n— <@${n.moderatorId}> • ${new Date(n.timestamp).toLocaleDateString()}\n\`ID: ${n.id}\``).join("\n\n");
  return i.reply({ embeds: [new EmbedBuilder().setColor(COLORS.purple).setTitle(`📝 Staff Notes — ${target.tag}`).setThumbnail(target.displayAvatarURL({ size: 128 })).setDescription(lines).setFooter({ text: `Total: ${list.length} note${list.length === 1 ? "" : "s"} • exocrumble mod` })], ephemeral: true });
}

async function handleAvatar(i: ChatInputCommandInteraction) {
  const target = i.options.getUser("user") ?? i.user;
  const avatar = target.displayAvatarURL({ size: 1024, extension: "png" });
  const embed = new EmbedBuilder().setColor(COLORS.info).setTitle(`🖼️ ${target.username}'s Avatar`).setImage(avatar).setFooter({ text: `ID: ${target.id} • exocrumble mod` });
  return i.reply({ embeds: [embed] });
}

async function handlePing(i: ChatInputCommandInteraction) {
  const sent = await i.reply({ embeds: [info("🏓 Pinging...")], fetchReply: true });
  const roundtrip = sent.createdTimestamp - i.createdTimestamp;
  return i.editReply({ embeds: [new EmbedBuilder().setColor(COLORS.success).setTitle("🏓 Pong!").addFields({ name: "🔁 Roundtrip", value: `${roundtrip}ms`, inline: true }, { name: "💓 API Heartbeat", value: `${Math.round(i.client.ws.ping)}ms`, inline: true }).setFooter(BOT_FOOTER)] });
}

const POLL_EMOJIS = ["1️⃣", "2️⃣", "3️⃣", "4️⃣", "5️⃣"] as const;

async function handlePoll(i: ChatInputCommandInteraction) {
  const question = i.options.getString("question", true);
  const opts = [
    i.options.getString("option1", true),
    i.options.getString("option2", true),
    i.options.getString("option3"),
    i.options.getString("option4"),
    i.options.getString("option5"),
  ].filter(Boolean) as string[];
  const lines = opts.map((o, idx) => `${POLL_EMOJIS[idx]}  **${o}**`).join("\n");
  const embed = new EmbedBuilder().setColor(COLORS.purple).setTitle(`📊 ${question}`).setDescription(lines).addFields({ name: "How to vote", value: "React with the emoji for your choice below!" }).setFooter({ text: `Poll by ${i.user.tag} • exocrumble mod` }).setTimestamp();
  await i.reply({ embeds: [embed] });
  const msg = await i.fetchReply();
  if (!msg) return;
  for (let idx = 0; idx < opts.length; idx++) {
    try { await msg.react(POLL_EMOJIS[idx]!); } catch { /* missing perms */ }
  }
}

async function handleReport(i: ChatInputCommandInteraction) {
  const target = i.options.getUser("user", true);
  const reason = i.options.getString("reason", true);
  const channelId = getReportChannel(i.guildId!) ?? getModlogChannel(i.guildId!);
  if (!channelId) {
    return i.reply({ embeds: [fail("No report channel", "Ask a moderator to set a report channel with `/modlog set`.")], ephemeral: true });
  }
  const ch = await i.client.channels.fetch(channelId).catch(() => null);
  if (!ch || !ch.isTextBased() || !("send" in ch)) {
    return i.reply({ embeds: [fail("Channel unavailable", "The report channel is misconfigured.")], ephemeral: true });
  }
  const reportEmbed = new EmbedBuilder().setColor(COLORS.pink).setTitle("🚨 New User Report").setThumbnail(target.displayAvatarURL({ size: 128 })).addFields({ name: "👤 Reported User", value: `${target.tag} (<@${target.id}>)`, inline: true }, { name: "📣 Reported By", value: `${i.user.tag} (<@${i.user.id}>)`, inline: true }, { name: "📋 Reason", value: reason }).setFooter({ text: `User ID: ${target.id} • exocrumble mod` }).setTimestamp();
  await (ch as TextChannel).send({ content: "@here", embeds: [reportEmbed] });
  return i.reply({ embeds: [ok("Report Submitted", "Your report has been sent to the moderators. Thank you!")], ephemeral: true });
}

async function handleAfk(i: ChatInputCommandInteraction) {
  const reason = i.options.getString("reason") ?? "AFK";
  setAfk(i.guildId!, i.user.id, reason);
  return i.reply({ embeds: [new EmbedBuilder().setColor(COLORS.neutral).setTitle("💤 AFK Set").setDescription(`You are now AFK: **${reason}**\nI'll let people know when they mention you.`).setFooter(BOT_FOOTER)], ephemeral: true });
}

// ─── Fun / Anyone handlers ────────────────────────────────────────────────────

const BALL_RESPONSES = [
  "🔮  It is certain!", "✅  Without a doubt!", "⭐  Yes, definitely!",
  "👍  As I see it, yes.", "🌟  Signs point to yes.",
  "🤔  Reply hazy — try again.", "⏳  Ask again later.", "😶  Better not tell you now.",
  "🌀  Cannot predict now.", "💭  Concentrate and ask again.",
  "❌  Don't count on it.", "🚫  My reply is no.", "💀  My sources say no.",
  "😬  Very doubtful.", "☠️  Outlook not so good.",
];

async function handleEightBall(i: ChatInputCommandInteraction) {
  const question = i.options.getString("question", true);
  const answer = BALL_RESPONSES[Math.floor(Math.random() * BALL_RESPONSES.length)]!;
  return i.reply({ embeds: [new EmbedBuilder().setColor(COLORS.purple).setTitle("🎱 Magic 8-Ball").addFields({ name: "❓ Question", value: question }, { name: "🔮 Answer", value: `**${answer}**` }).setFooter(BOT_FOOTER).setTimestamp()] });
}

async function handleRoll(i: ChatInputCommandInteraction) {
  const sides = i.options.getInteger("sides") ?? 6;
  const result = Math.floor(Math.random() * sides) + 1;
  return i.reply({ embeds: [new EmbedBuilder().setColor(COLORS.info).setTitle("🎲 Dice Roll").setDescription(`Rolling a **d${sides}**…\n\n# ${result}`).setFooter(BOT_FOOTER).setTimestamp()] });
}

async function handleChoose(i: ChatInputCommandInteraction) {
  const raw = i.options.getString("options", true);
  const opts = raw.split("|").map(s => s.trim()).filter(Boolean);
  if (opts.length < 2) return i.reply({ embeds: [fail("Need at least 2 options", "Separate options with `|`  e.g. `pizza | tacos | sushi`")], ephemeral: true });
  const pick = opts[Math.floor(Math.random() * opts.length)]!;
  return i.reply({ embeds: [new EmbedBuilder().setColor(COLORS.success).setTitle("🎯 Random Choice").addFields({ name: "🗂️ Options", value: opts.map((o, idx) => `${idx + 1}. ${o}`).join("\n") }, { name: "✅ Chosen", value: `**${pick}**` }).setFooter(BOT_FOOTER).setTimestamp()] });
}

async function handleCoinflip(i: ChatInputCommandInteraction) {
  const result = Math.random() < 0.5 ? "🪙  **Heads!**" : "🪙  **Tails!**";
  return i.reply({ embeds: [new EmbedBuilder().setColor(COLORS.warn).setTitle("🪙 Coin Flip").setDescription(result).setFooter(BOT_FOOTER).setTimestamp()] });
}

async function handleRoleinfo(i: ChatInputCommandInteraction) {
  const roleResolvable = i.options.getRole("role", true);
  const role = i.guild!.roles.cache.get(roleResolvable.id);
  if (!role) return i.reply({ embeds: [fail("Role not found", "Could not resolve role in this server.")], ephemeral: true });
  const memberCount = i.guild!.members.cache.filter(m => m.roles.cache.has(role.id)).size;
  return i.reply({ embeds: [new EmbedBuilder().setColor(role.color || COLORS.info).setTitle(`🎭 ${role.name}`).addFields({ name: "🪪 Role ID", value: role.id, inline: true }, { name: "👥 Members", value: `${memberCount}`, inline: true }, { name: "📅 Created", value: `<t:${Math.floor(role.createdTimestamp / 1000)}:R>`, inline: true }, { name: "🎨 Color", value: role.hexColor, inline: true }, { name: "📌 Hoisted", value: role.hoist ? "Yes" : "No", inline: true }, { name: "💬 Mentionable", value: role.mentionable ? "Yes" : "No", inline: true }).setFooter(BOT_FOOTER)] });
}

async function handleBotinfo(i: ChatInputCommandInteraction) {
  const uptime = process.uptime();
  const hours = Math.floor(uptime / 3600);
  const mins = Math.floor((uptime % 3600) / 60);
  const guilds = i.client.guilds.cache.size;
  const ping = Math.round(i.client.ws.ping);
  return i.reply({ embeds: [new EmbedBuilder().setColor(COLORS.purple).setTitle("🤖 Bot Info — exocrumble").setThumbnail(i.client.user?.displayAvatarURL({ size: 256 }) ?? null).addFields({ name: "📡 Ping", value: `${ping}ms`, inline: true }, { name: "⏱️ Uptime", value: `${hours}h ${mins}m`, inline: true }, { name: "🏘️ Servers", value: `${guilds}`, inline: true }, { name: "⚙️ Commands", value: `${commandDefs.length} slash + prefix`, inline: true }, { name: "📦 Library", value: "discord.js v14", inline: true }, { name: "🟢 Node.js", value: process.version, inline: true }).setFooter(BOT_FOOTER).setTimestamp()] });
}

async function handleChannelinfo(i: ChatInputCommandInteraction) {
  const ch = (i.options.getChannel("channel") ?? i.channel) as TextChannel;
  const topic = ch.topic ?? "No topic set";
  const created = Math.floor(ch.createdTimestamp! / 1000);
  const memberCount = ch.members?.size ?? 0;
  return i.reply({ embeds: [new EmbedBuilder().setColor(COLORS.info).setTitle(`📢 #${ch.name}`).addFields({ name: "🪪 Channel ID", value: ch.id, inline: true }, { name: "📅 Created", value: `<t:${created}:R>`, inline: true }, { name: "👥 Members", value: `${memberCount}`, inline: true }, { name: "🐢 Slowmode", value: ch.rateLimitPerUser ? `${ch.rateLimitPerUser}s` : "Off", inline: true }, { name: "🔞 NSFW", value: ch.nsfw ? "Yes" : "No", inline: true }, { name: "💬 Topic", value: topic, inline: false }).setFooter(BOT_FOOTER)] });
}

// ─── Mod handlers ─────────────────────────────────────────────────────────────

async function handleRolegive(i: ChatInputCommandInteraction) {
  const target = i.options.getMember("user") as GuildMember | null;
  if (!target) return i.reply({ embeds: [fail("User not found")], ephemeral: true });
  const role = i.options.getRole("role", true);
  if (role.managed) return i.reply({ embeds: [fail("Managed role", "Bot-managed roles cannot be assigned manually.")], ephemeral: true });
  if (target.roles.cache.has(role.id)) return i.reply({ embeds: [fail("Already has role", `${target.user.tag} already has <@&${role.id}>.`)], ephemeral: true });
  await target.roles.add(role.id, `Role given by ${i.user.tag}`);
  return i.reply({ embeds: [ok("Role Given", `Gave <@&${role.id}> to ${target.user.tag}.`)] });
}

async function handleRoleremove(i: ChatInputCommandInteraction) {
  const target = i.options.getMember("user") as GuildMember | null;
  if (!target) return i.reply({ embeds: [fail("User not found")], ephemeral: true });
  const role = i.options.getRole("role", true);
  if (!target.roles.cache.has(role.id)) return i.reply({ embeds: [fail("Role not found", `${target.user.tag} doesn't have <@&${role.id}>.`)], ephemeral: true });
  await target.roles.remove(role.id, `Role removed by ${i.user.tag}`);
  return i.reply({ embeds: [ok("Role Removed", `Removed <@&${role.id}> from ${target.user.tag}.`)] });
}

async function handleNickname(i: ChatInputCommandInteraction) {
  const target = i.options.getMember("user") as GuildMember | null;
  if (!target) return i.reply({ embeds: [fail("User not found")], ephemeral: true });
  const name = i.options.getString("name") ?? null;
  await target.setNickname(name, `Nick changed by ${i.user.tag}`);
  return i.reply({ embeds: [ok("Nickname Updated", name ? `Set nickname to **${name}** for ${target.user.tag}.` : `Cleared nickname for ${target.user.tag}.`)] });
}

async function handleAnnounce(i: ChatInputCommandInteraction) {
  const title = i.options.getString("title", true);
  const message = i.options.getString("message", true);
  const ch = (i.options.getChannel("channel") ?? i.channel) as TextChannel;
  const ping = i.options.getBoolean("ping") ?? false;
  const embed = new EmbedBuilder().setColor(COLORS.info).setTitle(`📢  ${title}`).setDescription(message).setFooter({ text: `Announced by ${i.user.tag} • exocrumble` }).setTimestamp();
  await ch.send({ content: ping ? "@everyone" : undefined, embeds: [embed] });
  return i.reply({ embeds: [ok("Announcement Sent", `Posted to ${ch}.`)], ephemeral: true });
}

async function handleHistory(i: ChatInputCommandInteraction) {
  const target = i.options.getUser("user", true);
  const guildId = i.guildId!;
  const warns = getWarnings(target.id, guildId);
  const notes = getNotes(target.id, guildId);
  const tempbans = getTempBansForUser(target.id, guildId);
  const entries: { ts: number; text: string }[] = [
    ...warns.map(w => ({ ts: w.timestamp, text: `⚠️ **Warn** — ${w.reason} (by <@${w.moderatorId}>)` })),
    ...notes.map(n => ({ ts: n.timestamp, text: `📝 **Note** — ${n.text} (by <@${n.moderatorId}>)` })),
    ...tempbans.map(t => ({ ts: t.expiresAt - 1, text: `🔨 **TempBan** — ${t.reason} (by <@${t.bannedBy}>)` })),
  ].sort((a, b) => b.ts - a.ts).slice(0, 15);
  if (entries.length === 0) return i.reply({ embeds: [info(`History for ${target.tag}`, "No mod actions on record.")], ephemeral: true });
  const lines = entries.map((e, idx) => `**${idx + 1}.** ${e.text}\n<t:${Math.floor(e.ts / 1000)}:R>`).join("\n\n");
  return i.reply({ embeds: [new EmbedBuilder().setColor(COLORS.warn).setTitle(`📜 Mod History — ${target.tag}`).setThumbnail(target.displayAvatarURL({ size: 128 })).setDescription(lines).setFooter({ text: `${entries.length} entries • exocrumble mod` })], ephemeral: true });
}

async function handleAntiraid(i: ChatInputCommandInteraction) {
  const sub = i.options.getSubcommand();
  if (sub === "off") {
    setAntiRaidConfig(i.guildId!, { enabled: false });
    return i.reply({ embeds: [ok("Anti-Raid Disabled", "New account detection is now off.")], ephemeral: true });
  }
  if (sub === "status") {
    const cfg = getAntiRaidConfig(i.guildId!);
    return i.reply({ embeds: [new EmbedBuilder().setColor(cfg.enabled ? COLORS.success : COLORS.neutral).setTitle("🛡️ Anti-Raid Status").addFields({ name: "🟢 Enabled", value: cfg.enabled ? "Yes" : "No", inline: true }, { name: "📅 Min Age", value: `${cfg.minAgeDays} days`, inline: true }, { name: "⚡ Action", value: cfg.action === "ban" ? "🔨 Ban" : "👢 Kick", inline: true }).setFooter(BOT_FOOTER)], ephemeral: true });
  }
  // on
  const minAgeDays = i.options.getInteger("min_age_days") ?? 7;
  const action = (i.options.getString("action") ?? "kick") as "kick" | "ban";
  setAntiRaidConfig(i.guildId!, { enabled: true, minAgeDays, action });
  return i.reply({ embeds: [ok("Anti-Raid Enabled", `Accounts younger than **${minAgeDays} days** will be **${action}ned** on join.`)], ephemeral: true });
}

async function handleClearnotes(i: ChatInputCommandInteraction) {
  const target = i.options.getUser("user", true);
  const count = clearNotes(target.id, i.guildId!);
  return i.reply({ embeds: [count > 0 ? ok("Notes Cleared", `Cleared **${count}** note${count === 1 ? "" : "s"} for ${target.tag}.`) : info("No Notes", `${target.tag} had no notes to clear.`)], ephemeral: true });
}

async function handleHelp(i: ChatInputCommandInteraction) {
  const embed = new EmbedBuilder()
    .setColor(COLORS.info)
    .setTitle("📖 Commands")
    .addFields(
      { name: "🔒 Channel", value: "`/lock` `/unlock` `/slowmode`", inline: false },
      { name: "🔨 Moderation", value: "`/mute` `/unmute` `/kick` `/ban` `/unban` `/purge` `/tempban`", inline: false },
      { name: "⚠️ Warnings", value: "`/warn` `/warnings` `/clearwarns` `/mywarnings`", inline: false },
      { name: "📝 Notes", value: "`/note` `/notes` `/clearnotes`", inline: false },
      { name: "📜 History", value: "`/history @user` — full mod history", inline: false },
      { name: "🎭 Roles", value: "`/rolegive` `/roleremove` `/roleinfo`\n`/nickname` — set/clear nickname", inline: false },
      { name: "📢 Announce", value: "`/announce` — post a custom embed announcement", inline: false },
      { name: "🛡️ Anti-Raid", value: "`/antiraid on/off/status` — auto-kick/ban new accounts", inline: false },
      { name: "📋 Modlog", value: "`/modlog set/off/status`", inline: false },
      { name: "🤖 Auto-Mod", value: "`/linkspam` — auto-ban link spammers\nWord filter always active", inline: false },
      { name: "🆓 Anyone — Fun", value: "`/8ball` `/roll` `/choose` `/coinflip`", inline: false },
      { name: "🆓 Anyone — Info", value: "`/ping` `/botinfo` `/userinfo` `/serverinfo`\n`/avatar` `/roleinfo` `/channelinfo`", inline: false },
      { name: "🆓 Anyone — Social", value: "`/afk` `/poll` `/report`", inline: false },
    )
    .setFooter({ text: "Use /command to see full options • exocrumble mod" });

  return i.reply({ embeds: [embed], ephemeral: true });
}

const PREFIX = "*";

function parseMentionOrId(str: string): string | null {
  const match = str.match(/^<@!?(\d+)>$/);
  if (match) return match[1]!;
  if (/^\d{17,20}$/.test(str)) return str;
  return null;
}

async function handlePrefixCommand(message: Message): Promise<boolean> {
  const content = message.content.trim();
  if (!content.startsWith(PREFIX)) return false;

  const parts = content.slice(PREFIX.length).trim().split(/\s+/);
  const command = parts.shift()?.toLowerCase();
  if (!command) return false;

  const guild = message.guild!;
  const invoker = message.member!;
  const channel = message.channel as TextChannel;

  const send = (embed: EmbedBuilder) =>
    channel.send({ embeds: [embed] }).catch(() => {});

  const noPerms = (need: string) =>
    send(fail("Missing Permissions", `You need **${need}** to run this command.`));

  try { await message.delete(); } catch { /* no Manage Messages */ }

  switch (command) {
    case "purge":
    case "clear": {
      if (!invoker.permissions.has(PermissionFlagsBits.ManageMessages)) {
        await noPerms("Manage Messages"); break;
      }
      const amount = parseInt(parts[0] ?? "");
      if (isNaN(amount) || amount < 1) {
        await send(fail("Invalid usage", "Usage: `*purge <amount> [@user]`\nExample: `*purge 1000`"));
        break;
      }
      const filterUserId = parts[1] ? parseMentionOrId(parts[1]) : null;
      let deleted = 0;
      let remaining = Math.min(amount, 100_000);

      const statusMsg = await channel.send({
        embeds: [info("🗑️ Purging...", `Deleting up to **${amount}** messages — please wait...`)],
      });

      while (remaining > 0) {
        const fetched = await channel.messages.fetch({ limit: 100 });
        let toDelete = filterUserId
          ? fetched.filter((m) => m.author.id === filterUserId)
          : fetched;
        toDelete = toDelete.filter((m) => m.id !== statusMsg.id);
        const chunk = toDelete.first(Math.min(remaining, 100));
        if (chunk.length === 0) break;
        const result = await channel.bulkDelete(chunk, true);
        deleted += result.size;
        remaining -= chunk.length;
        if (result.size === 0 || chunk.length < 100) break;
        await new Promise((r) => setTimeout(r, 1200));
      }

      await statusMsg.edit({
        embeds: [
          new EmbedBuilder()
            .setColor(COLORS.success)
            .setTitle("🗑️ Purge Complete")
            .addFields(
              { name: "🔢 Deleted", value: `${deleted} message${deleted === 1 ? "" : "s"}`, inline: true },
              { name: "👮 Moderator", value: message.author.tag, inline: true },
              ...(filterUserId ? [{ name: "👤 Filtered user", value: `<@${filterUserId}>`, inline: true }] : []),
            )
            .setTimestamp(),
        ],
      });
      setTimeout(() => statusMsg.delete().catch(() => {}), 6000);
      break;
    }

    case "ban": {
      if (!invoker.permissions.has(PermissionFlagsBits.BanMembers)) {
        await noPerms("Ban Members"); break;
      }
      const userId = parts[0] ? parseMentionOrId(parts[0]) : null;
      if (!userId) { await send(fail("Invalid usage", "Usage: `*ban <@user/id> [reason]`")); break; }
      const reason = parts.slice(1).join(" ") || "No reason provided";
      const target = await guild.members.fetch(userId).catch(() => null);
      if (target && !target.bannable) { await send(fail("Cannot ban", "I don't have permission to ban this user.")); break; }
      if (target) {
        try { await target.send({ embeds: [new EmbedBuilder().setColor(COLORS.error).setTitle(`🔨 You have been banned from ${guild.name}`).addFields({ name: "📋 Reason", value: reason }).setTimestamp()] }); } catch { /* DMs off */ }
      }
      await guild.members.ban(userId, { reason, deleteMessageSeconds: 0 });
      await send(new EmbedBuilder().setColor(COLORS.error).setTitle("🔨 Member Banned").addFields({ name: "👤 User", value: `<@${userId}>`, inline: true }, { name: "👮 Moderator", value: message.author.tag, inline: true }, { name: "📋 Reason", value: reason }).setTimestamp());
      break;
    }

    case "unban": {
      if (!invoker.permissions.has(PermissionFlagsBits.BanMembers)) {
        await noPerms("Ban Members"); break;
      }
      const userId = parts[0] ?? null;
      if (!userId || !/^\d{17,20}$/.test(userId)) { await send(fail("Invalid usage", "Usage: `*unban <user_id> [reason]`")); break; }
      const reason = parts.slice(1).join(" ") || "No reason provided";
      try {
        await guild.members.unban(userId, reason);
        await send(new EmbedBuilder().setColor(COLORS.success).setTitle("✅ User Unbanned").addFields({ name: "👤 User ID", value: userId, inline: true }, { name: "👮 Moderator", value: message.author.tag, inline: true }, { name: "📋 Reason", value: reason }).setTimestamp());
      } catch {
        await send(fail("Unban failed", "User not found in the ban list."));
      }
      break;
    }

    case "kick": {
      if (!invoker.permissions.has(PermissionFlagsBits.KickMembers)) {
        await noPerms("Kick Members"); break;
      }
      const userId = parts[0] ? parseMentionOrId(parts[0]) : null;
      if (!userId) { await send(fail("Invalid usage", "Usage: `*kick <@user/id> [reason]`")); break; }
      const reason = parts.slice(1).join(" ") || "No reason provided";
      const target = await guild.members.fetch(userId).catch(() => null);
      if (!target) { await send(fail("User not found", "That member is not in this server.")); break; }
      if (!target.kickable) { await send(fail("Cannot kick", "I don't have permission to kick this user.")); break; }
      try { await target.send({ embeds: [new EmbedBuilder().setColor(COLORS.error).setTitle(`👢 You have been kicked from ${guild.name}`).addFields({ name: "📋 Reason", value: reason }).setTimestamp()] }); } catch { /* DMs off */ }
      await target.kick(reason);
      await send(new EmbedBuilder().setColor(COLORS.warn).setTitle("👢 Member Kicked").setThumbnail(target.user.displayAvatarURL({ size: 128 })).addFields({ name: "👤 User", value: target.user.tag, inline: true }, { name: "👮 Moderator", value: message.author.tag, inline: true }, { name: "📋 Reason", value: reason }).setTimestamp());
      break;
    }

    case "mute":
    case "timeout": {
      if (!invoker.permissions.has(PermissionFlagsBits.ModerateMembers)) {
        await noPerms("Moderate Members"); break;
      }
      const userId = parts[0] ? parseMentionOrId(parts[0]) : null;
      if (!userId) { await send(fail("Invalid usage", "Usage: `*mute <@user/id> <duration> [reason]`\nExample: `*mute @User 10m spamming`")); break; }
      const durationStr = parts[1] ?? "";
      const ms = parseDuration(durationStr);
      if (!ms) { await send(fail("Invalid duration", "Use: `10s` `5m` `2h` `1d` `1w` (max 28d)")); break; }
      if (ms > 2_419_200_000) { await send(fail("Too long", "Max timeout is 28 days.")); break; }
      const reason = parts.slice(2).join(" ") || "No reason provided";
      const target = await guild.members.fetch(userId).catch(() => null);
      if (!target) { await send(fail("User not found", "That member is not in this server.")); break; }
      if (!target.moderatable) { await send(fail("Cannot mute", "I don't have permission to timeout this user.")); break; }
      await target.timeout(ms, reason);
      try { await target.send({ embeds: [new EmbedBuilder().setColor(COLORS.warn).setTitle(`🔇 You have been muted in ${guild.name}`).addFields({ name: "⏱ Duration", value: formatDuration(ms), inline: true }, { name: "👮 Moderator", value: message.author.tag, inline: true }, { name: "📋 Reason", value: reason }).setTimestamp()] }); } catch { /* DMs off */ }
      await send(new EmbedBuilder().setColor(COLORS.warn).setTitle("🔇 Member Muted").setThumbnail(target.user.displayAvatarURL({ size: 128 })).addFields({ name: "👤 User", value: target.user.tag, inline: true }, { name: "⏱ Duration", value: formatDuration(ms), inline: true }, { name: "👮 Moderator", value: message.author.tag, inline: true }, { name: "📋 Reason", value: reason }).setTimestamp());
      break;
    }

    case "unmute": {
      if (!invoker.permissions.has(PermissionFlagsBits.ModerateMembers)) {
        await noPerms("Moderate Members"); break;
      }
      const userId = parts[0] ? parseMentionOrId(parts[0]) : null;
      if (!userId) { await send(fail("Invalid usage", "Usage: `*unmute <@user/id> [reason]`")); break; }
      const reason = parts.slice(1).join(" ") || "No reason provided";
      const target = await guild.members.fetch(userId).catch(() => null);
      if (!target) { await send(fail("User not found", "That member is not in this server.")); break; }
      if (!target.isCommunicationDisabled()) { await send(fail("Not muted", "This user doesn't have an active timeout.")); break; }
      await target.timeout(null, reason);
      await send(new EmbedBuilder().setColor(COLORS.success).setTitle("🔊 Member Unmuted").setThumbnail(target.user.displayAvatarURL({ size: 128 })).addFields({ name: "👤 User", value: target.user.tag, inline: true }, { name: "👮 Moderator", value: message.author.tag, inline: true }, { name: "📋 Reason", value: reason }).setTimestamp());
      break;
    }

    case "warn": {
      if (!invoker.permissions.has(PermissionFlagsBits.ModerateMembers)) {
        await noPerms("Moderate Members"); break;
      }
      const userId = parts[0] ? parseMentionOrId(parts[0]) : null;
      if (!userId || parts.length < 2) { await send(fail("Invalid usage", "Usage: `*warn <@user/id> <reason>`")); break; }
      const reason = parts.slice(1).join(" ");
      const target = await guild.members.fetch(userId).catch(() => null);
      const targetUser = target?.user ?? await guild.client.users.fetch(userId).catch(() => null);
      if (!targetUser) { await send(fail("User not found")); break; }
      const warning = addWarning(userId, guild.id, message.author.id, reason);
      const total = getWarnings(userId, guild.id).length;
      if (target) {
        try { await target.send({ embeds: [new EmbedBuilder().setColor(COLORS.warn).setTitle(`⚠️ Warning in ${guild.name}`).addFields({ name: "📋 Reason", value: reason }, { name: "🔢 Total Warnings", value: `${total}`, inline: true }).setTimestamp()] }); } catch { /* DMs off */ }
      }
      await send(new EmbedBuilder().setColor(COLORS.warn).setTitle("⚠️ Member Warned").setThumbnail(targetUser.displayAvatarURL({ size: 128 })).addFields({ name: "👤 User", value: targetUser.tag, inline: true }, { name: "🔢 Total Warnings", value: `${total}`, inline: true }, { name: "👮 Moderator", value: message.author.tag, inline: true }, { name: "📋 Reason", value: reason }).setFooter({ text: `Warning ID: ${warning.id}` }).setTimestamp());
      break;
    }

    case "warnings": {
      if (!invoker.permissions.has(PermissionFlagsBits.ModerateMembers)) {
        await noPerms("Moderate Members"); break;
      }
      const userId = parts[0] ? parseMentionOrId(parts[0]) : null;
      if (!userId) { await send(fail("Invalid usage", "Usage: `*warnings <@user/id>`")); break; }
      const list = getWarnings(userId, guild.id);
      if (list.length === 0) {
        await send(info(`Warnings for <@${userId}>`, "No warnings on record. ✅")); break;
      }
      const lines = list.slice(-10).reverse().map((w, i) => `**${i + 1}.** ${w.reason} — <@${w.moderatorId}> • ${new Date(w.timestamp).toLocaleDateString()}\n\`ID: ${w.id}\``).join("\n\n");
      await send(new EmbedBuilder().setColor(COLORS.warn).setTitle(`⚠️ Warnings for <@${userId}>`).setDescription(lines).setFooter({ text: `Total: ${list.length}` }));
      break;
    }

    case "clearwarns": {
      if (!invoker.permissions.has(PermissionFlagsBits.ModerateMembers)) {
        await noPerms("Moderate Members"); break;
      }
      const userId = parts[0] ? parseMentionOrId(parts[0]) : null;
      if (!userId) { await send(fail("Invalid usage", "Usage: `*clearwarns <@user/id>`")); break; }
      const count = clearWarnings(userId, guild.id);
      await send(count > 0 ? ok("Warnings Cleared", `Cleared **${count}** warning${count === 1 ? "" : "s"} for <@${userId}>.`) : ok("No Warnings", `<@${userId}> had no warnings to clear.`));
      break;
    }

    case "lock": {
      if (!invoker.permissions.has(PermissionFlagsBits.ManageChannels)) {
        await noPerms("Manage Channels"); break;
      }
      const reason = parts.join(" ") || "No reason provided";
      await channel.permissionOverwrites.edit(guild.roles.everyone, { SendMessages: false, SendMessagesInThreads: false, AddReactions: false });
      await send(new EmbedBuilder().setColor(COLORS.error).setTitle("🔒 Channel Locked").addFields({ name: "📍 Channel", value: `${channel}`, inline: true }, { name: "👮 Moderator", value: message.author.tag, inline: true }, { name: "📋 Reason", value: reason }).setTimestamp());
      break;
    }

    case "unlock": {
      if (!invoker.permissions.has(PermissionFlagsBits.ManageChannels)) {
        await noPerms("Manage Channels"); break;
      }
      const reason = parts.join(" ") || "No reason provided";
      await channel.permissionOverwrites.edit(guild.roles.everyone, { SendMessages: null, SendMessagesInThreads: null, AddReactions: null });
      await send(new EmbedBuilder().setColor(COLORS.success).setTitle("🔓 Channel Unlocked").addFields({ name: "📍 Channel", value: `${channel}`, inline: true }, { name: "👮 Moderator", value: message.author.tag, inline: true }, { name: "📋 Reason", value: reason }).setTimestamp());
      break;
    }

    case "slowmode": {
      if (!invoker.permissions.has(PermissionFlagsBits.ManageChannels)) {
        await noPerms("Manage Channels"); break;
      }
      const seconds = parseInt(parts[0] ?? "");
      if (isNaN(seconds) || seconds < 0 || seconds > 21600) { await send(fail("Invalid usage", "Usage: `*slowmode <seconds>` (0–21600, 0 = off)")); break; }
      await channel.setRateLimitPerUser(seconds);
      await send(ok("Slowmode Updated", seconds === 0 ? `Slowmode disabled in ${channel}.` : `Slowmode set to **${seconds}s** in ${channel}.`));
      break;
    }

    case "say": {
      if (!invoker.permissions.has(PermissionFlagsBits.ManageMessages)) {
        await noPerms("Manage Messages"); break;
      }
      const text = parts.join(" ");
      if (!text) { await send(fail("Invalid usage", "Usage: `*say <message>`")); break; }
      await channel.send(text);
      break;
    }

    case "userinfo": {
      const userId = parts[0] ? parseMentionOrId(parts[0]) : message.author.id;
      const targetUser = userId ? await guild.client.users.fetch(userId).catch(() => null) : message.author;
      if (!targetUser) { await send(fail("User not found")); break; }
      const targetMember = await guild.members.fetch(targetUser.id).catch(() => null);
      const embed = new EmbedBuilder().setColor(COLORS.info).setTitle(targetUser.username).setThumbnail(targetUser.displayAvatarURL({ size: 256 })).addFields({ name: "🪪 User ID", value: targetUser.id, inline: true }, { name: "📅 Account Created", value: `<t:${Math.floor(targetUser.createdTimestamp / 1000)}:R>`, inline: true });
      if (targetMember) embed.addFields({ name: "📥 Joined Server", value: targetMember.joinedTimestamp ? `<t:${Math.floor(targetMember.joinedTimestamp / 1000)}:R>` : "Unknown", inline: true }, { name: "🏷️ Nickname", value: targetMember.nickname ?? "None", inline: true }, { name: `🎭 Roles (${targetMember.roles.cache.size - 1})`, value: targetMember.roles.cache.filter(r => r.id !== guild.id).map(r => r.toString()).slice(0, 10).join(", ") || "None" });
      await send(embed);
      break;
    }

    case "serverinfo": {
      await guild.fetch();
      await send(new EmbedBuilder().setColor(COLORS.info).setTitle(guild.name).setThumbnail(guild.iconURL({ size: 256 })).addFields({ name: "🪪 Server ID", value: guild.id, inline: true }, { name: "👑 Owner", value: `<@${guild.ownerId}>`, inline: true }, { name: "📅 Created", value: `<t:${Math.floor(guild.createdTimestamp / 1000)}:R>`, inline: true }, { name: "👥 Members", value: `${guild.memberCount}`, inline: true }, { name: "📢 Channels", value: `${guild.channels.cache.size}`, inline: true }, { name: "🎭 Roles", value: `${guild.roles.cache.size}`, inline: true }).setTimestamp());
      break;
    }

    case "avatar": {
      const userId = parts[0] ? parseMentionOrId(parts[0]) : message.author.id;
      const targetUser = userId ? await guild.client.users.fetch(userId).catch(() => null) : message.author;
      if (!targetUser) { await send(fail("User not found")); break; }
      const avatar = targetUser.displayAvatarURL({ size: 1024, extension: "png" as const });
      await send(new EmbedBuilder().setColor(COLORS.info).setTitle(`🖼️ ${targetUser.username}'s Avatar`).setImage(avatar).setFooter({ text: `ID: ${targetUser.id} • exocrumble mod` }));
      break;
    }

    case "ping": {
      const pingMsg = await channel.send({ embeds: [info("🏓 Pinging...")] });
      const trip = pingMsg.createdTimestamp - message.createdTimestamp;
      await pingMsg.edit({ embeds: [new EmbedBuilder().setColor(COLORS.success).setTitle("🏓 Pong!").addFields({ name: "🔁 Roundtrip", value: `${trip}ms`, inline: true }, { name: "💓 API Heartbeat", value: `${Math.round(guild.client.ws.ping)}ms`, inline: true }).setFooter(BOT_FOOTER)] });
      break;
    }

    case "poll": {
      const rawText = parts.join(" ");
      const segments = rawText.split("|").map(s => s.trim()).filter(Boolean);
      if (segments.length < 3) { await send(fail("Invalid usage", "Usage: `*poll Question | Option1 | Option2 | ...`\nExample: `*poll Best pet? | Dog | Cat | Fish`")); break; }
      const question = segments[0]!;
      const opts = segments.slice(1, 6);
      const lines = opts.map((o, idx) => `${POLL_EMOJIS[idx]}  **${o}**`).join("\n");
      const pollEmbed = new EmbedBuilder().setColor(COLORS.purple).setTitle(`📊 ${question}`).setDescription(lines).addFields({ name: "How to vote", value: "React with the emoji for your choice!" }).setFooter({ text: `Poll by ${message.author.tag} • exocrumble mod` }).setTimestamp();
      const pollMsg = await channel.send({ embeds: [pollEmbed] });
      for (let idx = 0; idx < opts.length; idx++) {
        try { await pollMsg.react(POLL_EMOJIS[idx]!); } catch { /* missing perms */ }
      }
      break;
    }

    case "report": {
      const userId = parts[0] ? parseMentionOrId(parts[0]) : null;
      if (!userId || parts.length < 2) { await send(fail("Invalid usage", "Usage: `*report <@user/id> <reason>`")); break; }
      const reason = parts.slice(1).join(" ");
      const targetUser = await guild.client.users.fetch(userId).catch(() => null);
      const channelId = getReportChannel(guild.id) ?? getModlogChannel(guild.id);
      if (!channelId) { await send(fail("No report channel", "No report channel is configured. Ask a moderator to use `/modlog set`.")); break; }
      const rch = await guild.client.channels.fetch(channelId).catch(() => null);
      if (rch && rch.isTextBased() && "send" in rch) {
        await (rch as TextChannel).send({ content: "@here", embeds: [new EmbedBuilder().setColor(COLORS.pink).setTitle("🚨 New User Report").setThumbnail(targetUser?.displayAvatarURL({ size: 128 }) ?? null).addFields({ name: "👤 Reported User", value: `<@${userId}>${targetUser ? ` (${targetUser.tag})` : ""}`, inline: true }, { name: "📣 Reported By", value: `${message.author.tag}`, inline: true }, { name: "📋 Reason", value: reason }).setFooter({ text: `User ID: ${userId} • exocrumble mod` }).setTimestamp()] });
      }
      const reportConfirm = await send(ok("Report Submitted", "Your report has been sent to the moderators."));
      if (reportConfirm) setTimeout(() => reportConfirm.delete?.().catch(() => {}), 8_000);
      break;
    }

    case "afk": {
      const reason = parts.join(" ") || "AFK";
      setAfk(guild.id, message.author.id, reason);
      const afkMsg = await send(new EmbedBuilder().setColor(COLORS.neutral).setTitle("💤 AFK Set").setDescription(`${message.author}, you are now AFK: **${reason}**\nI'll let people know when they mention you.`).setFooter(BOT_FOOTER));
      if (afkMsg) setTimeout(() => afkMsg.delete?.().catch(() => {}), 8_000);
      break;
    }

    case "tempban": {
      if (!invoker.permissions.has(PermissionFlagsBits.BanMembers)) { await noPerms("Ban Members"); break; }
      const userId = parts[0] ? parseMentionOrId(parts[0]) : null;
      if (!userId) { await send(fail("Invalid usage", "Usage: `*tempban <@user/id> <duration> [reason]`")); break; }
      const ms = parseDuration(parts[1] ?? "");
      if (!ms || ms < 60_000) { await send(fail("Invalid duration", "Minimum is 1 minute. Examples: `10m` `2h` `7d`")); break; }
      const reason = parts.slice(2).join(" ") || "No reason provided";
      const targetUser = await guild.client.users.fetch(userId).catch(() => null);
      const targetMember = await guild.members.fetch(userId).catch(() => null);
      if (targetMember && !targetMember.bannable) { await send(fail("Cannot ban", "I don't have permission to ban this user.")); break; }
      if (targetMember) { try { await targetMember.send({ embeds: [new EmbedBuilder().setColor(COLORS.error).setTitle(`🔨 Temporarily Banned from ${guild.name}`).addFields({ name: "⏱ Duration", value: formatDuration(ms), inline: true }, { name: "📋 Reason", value: reason }).setTimestamp()] }); } catch { /* DMs off */ } }
      const expiresAt = Date.now() + ms;
      await guild.members.ban(userId, { reason: `[TempBan ${formatDuration(ms)}] ${reason}`, deleteMessageSeconds: 0 });
      addTempBan({ userId, guildId: guild.id, reason, expiresAt, bannedBy: message.author.id });
      const caseNum = nextCaseNumber(guild.id);
      void sendModLog(guild.id, modLogEmbed({ caseNum, action: "🔨 TEMPBAN", color: COLORS.error, targetTag: targetUser?.tag ?? userId, targetId: userId, targetAvatar: targetUser?.displayAvatarURL({ size: 128 }) ?? "", moderatorTag: message.author.tag, reason, extra: [{ name: "⏱ Duration", value: formatDuration(ms), inline: true }, { name: "⏰ Expires", value: `<t:${Math.floor(expiresAt / 1000)}:R>`, inline: true }] }));
      await send(new EmbedBuilder().setColor(COLORS.error).setTitle("🔨 Member Temp-Banned").addFields({ name: "👤 User", value: targetUser ? targetUser.tag : userId, inline: true }, { name: "⏱ Duration", value: formatDuration(ms), inline: true }, { name: "⏰ Expires", value: `<t:${Math.floor(expiresAt / 1000)}:R>`, inline: true }, { name: "👮 Moderator", value: message.author.tag, inline: true }, { name: "📋 Reason", value: reason }).setFooter({ text: `Case #${caseNum}` }).setTimestamp());
      break;
    }

    case "note": {
      if (!invoker.permissions.has(PermissionFlagsBits.ModerateMembers)) { await noPerms("Moderate Members"); break; }
      const userId = parts[0] ? parseMentionOrId(parts[0]) : null;
      if (!userId || parts.length < 2) { await send(fail("Invalid usage", "Usage: `*note <@user/id> <text>`")); break; }
      const text = parts.slice(1).join(" ");
      const note = addNote(userId, guild.id, message.author.id, text);
      const total = getNotes(userId, guild.id).length;
      const notifyEmbed = await send(ok("Note Added", `**User:** <@${userId}>\n**Note:** ${text}`).addFields({ name: "🔢 Total", value: `${total}`, inline: true }).setFooter({ text: `Note ID: ${note.id}` }));
      if (notifyEmbed) setTimeout(() => notifyEmbed.delete?.().catch(() => {}), 8_000);
      break;
    }

    case "notes": {
      if (!invoker.permissions.has(PermissionFlagsBits.ModerateMembers)) { await noPerms("Moderate Members"); break; }
      const userId = parts[0] ? parseMentionOrId(parts[0]) : null;
      if (!userId) { await send(fail("Invalid usage", "Usage: `*notes <@user/id>`")); break; }
      const list = getNotes(userId, guild.id);
      if (list.length === 0) { await send(info(`Notes for <@${userId}>`, "No staff notes on record.")); break; }
      const lines = list.slice(-15).reverse().map((n, idx) => `**${idx + 1}.** ${n.text}\n— <@${n.moderatorId}> • ${new Date(n.timestamp).toLocaleDateString()}\n\`ID: ${n.id}\``).join("\n\n");
      await send(new EmbedBuilder().setColor(COLORS.purple).setTitle(`📝 Staff Notes — <@${userId}>`).setDescription(lines).setFooter({ text: `Total: ${list.length} • exocrumble mod` }));
      break;
    }

    // ─── Fun / Anyone prefix commands ─────────────────────────────────────────

    case "8ball": {
      if (!parts[0]) { await send(fail("Missing question", "Usage: `*8ball <question>`")); break; }
      const question = parts.join(" ");
      const answer = BALL_RESPONSES[Math.floor(Math.random() * BALL_RESPONSES.length)]!;
      await send(new EmbedBuilder().setColor(COLORS.purple).setTitle("🎱 Magic 8-Ball").addFields({ name: "❓ Question", value: question }, { name: "🔮 Answer", value: `**${answer}**` }).setFooter(BOT_FOOTER).setTimestamp());
      break;
    }

    case "roll": {
      const sides = parseInt(parts[0] ?? "6", 10);
      if (isNaN(sides) || sides < 2 || sides > 1000) { await send(fail("Invalid sides", "Must be between 2 and 1000.  Example: `*roll 20`")); break; }
      const result = Math.floor(Math.random() * sides) + 1;
      await send(new EmbedBuilder().setColor(COLORS.info).setTitle("🎲 Dice Roll").setDescription(`Rolling a **d${sides}**…\n\n# ${result}`).setFooter(BOT_FOOTER).setTimestamp());
      break;
    }

    case "choose": {
      const raw = parts.join(" ");
      const opts = raw.split("|").map(s => s.trim()).filter(Boolean);
      if (opts.length < 2) { await send(fail("Need at least 2 options", "Separate with `|`  e.g. `*choose pizza | sushi | tacos`")); break; }
      const pick = opts[Math.floor(Math.random() * opts.length)]!;
      await send(new EmbedBuilder().setColor(COLORS.success).setTitle("🎯 Random Choice").addFields({ name: "🗂️ Options", value: opts.map((o, idx) => `${idx + 1}. ${o}`).join("\n") }, { name: "✅ Chosen", value: `**${pick}**` }).setFooter(BOT_FOOTER).setTimestamp());
      break;
    }

    case "coinflip": {
      const result = Math.random() < 0.5 ? "🪙  **Heads!**" : "🪙  **Tails!**";
      await send(new EmbedBuilder().setColor(COLORS.warn).setTitle("🪙 Coin Flip").setDescription(result).setFooter(BOT_FOOTER).setTimestamp());
      break;
    }

    case "roleinfo": {
      const roleRaw = parts[0];
      if (!roleRaw) { await send(fail("Missing role", "Usage: `*roleinfo <@role/id>`")); break; }
      const roleId = roleRaw.replace(/[^0-9]/g, "");
      const role = guild.roles.cache.get(roleId);
      if (!role) { await send(fail("Role not found", "Mention a role or provide its ID.")); break; }
      const memberCount = guild.members.cache.filter(m => m.roles.cache.has(role.id)).size;
      await send(new EmbedBuilder().setColor(role.color || COLORS.info).setTitle(`🎭 ${role.name}`).addFields({ name: "🪪 Role ID", value: role.id, inline: true }, { name: "👥 Members", value: `${memberCount}`, inline: true }, { name: "📅 Created", value: `<t:${Math.floor(role.createdTimestamp / 1000)}:R>`, inline: true }, { name: "🎨 Color", value: role.hexColor, inline: true }, { name: "📌 Hoisted", value: role.hoist ? "Yes" : "No", inline: true }, { name: "💬 Mentionable", value: role.mentionable ? "Yes" : "No", inline: true }).setFooter(BOT_FOOTER));
      break;
    }

    case "botinfo": {
      const uptime = process.uptime();
      const hours = Math.floor(uptime / 3600), mins = Math.floor((uptime % 3600) / 60);
      const ping = Math.round(guild.client.ws.ping);
      await send(new EmbedBuilder().setColor(COLORS.purple).setTitle("🤖 Bot Info — exocrumble").setThumbnail(guild.client.user?.displayAvatarURL({ size: 256 }) ?? null).addFields({ name: "📡 Ping", value: `${ping}ms`, inline: true }, { name: "⏱️ Uptime", value: `${hours}h ${mins}m`, inline: true }, { name: "🏘️ Servers", value: `${guild.client.guilds.cache.size}`, inline: true }, { name: "⚙️ Commands", value: `${commandDefs.length} slash + prefix`, inline: true }).setFooter(BOT_FOOTER).setTimestamp());
      break;
    }

    case "channelinfo": {
      const ch = message.channel as TextChannel;
      await send(new EmbedBuilder().setColor(COLORS.info).setTitle(`📢 #${ch.name}`).addFields({ name: "🪪 Channel ID", value: ch.id, inline: true }, { name: "📅 Created", value: `<t:${Math.floor(ch.createdTimestamp! / 1000)}:R>`, inline: true }, { name: "🐢 Slowmode", value: ch.rateLimitPerUser ? `${ch.rateLimitPerUser}s` : "Off", inline: true }, { name: "💬 Topic", value: ch.topic ?? "No topic set", inline: false }).setFooter(BOT_FOOTER));
      break;
    }

    // ─── Mod prefix commands ───────────────────────────────────────────────────

    case "rolegive": {
      if (!invoker.permissions.has(PermissionFlagsBits.ManageRoles)) { await noPerms("Manage Roles"); break; }
      const userId = parts[0] ? parseMentionOrId(parts[0]) : null;
      const roleId = parts[1]?.replace(/[^0-9]/g, "") ?? "";
      if (!userId || !roleId) { await send(fail("Invalid usage", "Usage: `*rolegive <@user> <@role>`")); break; }
      const target = await guild.members.fetch(userId).catch(() => null);
      const role = guild.roles.cache.get(roleId);
      if (!target || !role) { await send(fail("Not found", "Could not find that user or role.")); break; }
      if (role.managed) { await send(fail("Managed role", "Bot-managed roles cannot be assigned manually.")); break; }
      await target.roles.add(roleId, `Role given by ${message.author.tag}`);
      await send(ok("Role Given", `Gave <@&${roleId}> to ${target.user.tag}.`));
      break;
    }

    case "roleremove": {
      if (!invoker.permissions.has(PermissionFlagsBits.ManageRoles)) { await noPerms("Manage Roles"); break; }
      const userId = parts[0] ? parseMentionOrId(parts[0]) : null;
      const roleId = parts[1]?.replace(/[^0-9]/g, "") ?? "";
      if (!userId || !roleId) { await send(fail("Invalid usage", "Usage: `*roleremove <@user> <@role>`")); break; }
      const target = await guild.members.fetch(userId).catch(() => null);
      if (!target) { await send(fail("User not found")); break; }
      await target.roles.remove(roleId, `Role removed by ${message.author.tag}`);
      await send(ok("Role Removed", `Removed <@&${roleId}> from ${target.user.tag}.`));
      break;
    }

    case "nick":
    case "nickname": {
      if (!invoker.permissions.has(PermissionFlagsBits.ManageNicknames)) { await noPerms("Manage Nicknames"); break; }
      const userId = parts[0] ? parseMentionOrId(parts[0]) : null;
      if (!userId) { await send(fail("Invalid usage", "Usage: `*nickname <@user> [new name]`")); break; }
      const target = await guild.members.fetch(userId).catch(() => null);
      if (!target) { await send(fail("User not found")); break; }
      const name = parts.slice(1).join(" ") || null;
      await target.setNickname(name, `Nick changed by ${message.author.tag}`);
      await send(ok("Nickname Updated", name ? `Set nickname to **${name}** for ${target.user.tag}.` : `Cleared nickname for ${target.user.tag}.`));
      break;
    }

    case "announce": {
      if (!invoker.permissions.has(PermissionFlagsBits.ManageMessages)) { await noPerms("Manage Messages"); break; }
      const raw = parts.join(" ");
      const sepIdx = raw.indexOf("|");
      const title = (sepIdx !== -1 ? raw.slice(0, sepIdx) : "📢 Announcement").trim();
      const body = (sepIdx !== -1 ? raw.slice(sepIdx + 1) : raw).trim();
      if (!body) { await send(fail("Missing message", "Usage: `*announce Title | Message body`")); break; }
      const embed = new EmbedBuilder().setColor(COLORS.info).setTitle(`📢  ${title}`).setDescription(body).setFooter({ text: `Announced by ${message.author.tag} • exocrumble` }).setTimestamp();
      await (message.channel as TextChannel).send({ embeds: [embed] });
      await message.delete().catch(() => {});
      break;
    }

    case "history": {
      if (!invoker.permissions.has(PermissionFlagsBits.ModerateMembers)) { await noPerms("Moderate Members"); break; }
      const userId = parts[0] ? parseMentionOrId(parts[0]) : null;
      if (!userId) { await send(fail("Invalid usage", "Usage: `*history <@user/id>`")); break; }
      const targetUser = await guild.client.users.fetch(userId).catch(() => null);
      const warns = getWarnings(userId, guild.id);
      const notesList = getNotes(userId, guild.id);
      const tempbans = getTempBansForUser(userId, guild.id);
      const entries: { ts: number; text: string }[] = [
        ...warns.map(w => ({ ts: w.timestamp, text: `⚠️ **Warn** — ${w.reason} (by <@${w.moderatorId}>)` })),
        ...notesList.map(n => ({ ts: n.timestamp, text: `📝 **Note** — ${n.text} (by <@${n.moderatorId}>)` })),
        ...tempbans.map(t => ({ ts: t.expiresAt - 1, text: `🔨 **TempBan** — ${t.reason} (by <@${t.bannedBy}>)` })),
      ].sort((a, b) => b.ts - a.ts).slice(0, 15);
      if (entries.length === 0) { await send(info(`History for <@${userId}>`, "No mod actions on record.")); break; }
      const lines = entries.map((e, idx) => `**${idx + 1}.** ${e.text}\n<t:${Math.floor(e.ts / 1000)}:R>`).join("\n\n");
      await send(new EmbedBuilder().setColor(COLORS.warn).setTitle(`📜 Mod History — ${targetUser?.tag ?? userId}`).setThumbnail(targetUser?.displayAvatarURL({ size: 128 }) ?? null).setDescription(lines).setFooter({ text: `${entries.length} entries • exocrumble mod` }));
      break;
    }

    case "antiraid": {
      if (!invoker.permissions.has(PermissionFlagsBits.Administrator)) { await noPerms("Administrator"); break; }
      const sub = parts[0]?.toLowerCase();
      if (sub === "off") {
        setAntiRaidConfig(guild.id, { enabled: false });
        await send(ok("Anti-Raid Disabled", "New account detection is now off."));
      } else if (sub === "status") {
        const cfg = getAntiRaidConfig(guild.id);
        await send(new EmbedBuilder().setColor(cfg.enabled ? COLORS.success : COLORS.neutral).setTitle("🛡️ Anti-Raid Status").addFields({ name: "🟢 Enabled", value: cfg.enabled ? "Yes" : "No", inline: true }, { name: "📅 Min Age", value: `${cfg.minAgeDays} days`, inline: true }, { name: "⚡ Action", value: cfg.action === "ban" ? "🔨 Ban" : "👢 Kick", inline: true }).setFooter(BOT_FOOTER));
      } else if (sub === "on") {
        const minAgeDays = parseInt(parts[1] ?? "7", 10);
        const action = (parts[2] === "ban" ? "ban" : "kick") as "kick" | "ban";
        setAntiRaidConfig(guild.id, { enabled: true, minAgeDays: isNaN(minAgeDays) ? 7 : minAgeDays, action });
        await send(ok("Anti-Raid Enabled", `Accounts younger than **${minAgeDays} days** will be **${action}ned** on join.`));
      } else {
        await send(fail("Invalid usage", "Usage: `*antiraid on [days] [kick|ban]`  `*antiraid off`  `*antiraid status`"));
      }
      break;
    }

    case "clearnotes": {
      if (!invoker.permissions.has(PermissionFlagsBits.ModerateMembers)) { await noPerms("Moderate Members"); break; }
      const userId = parts[0] ? parseMentionOrId(parts[0]) : null;
      if (!userId) { await send(fail("Invalid usage", "Usage: `*clearnotes <@user/id>`")); break; }
      const targetUser = await guild.client.users.fetch(userId).catch(() => null);
      const count = clearNotes(userId, guild.id);
      await send(count > 0 ? ok("Notes Cleared", `Cleared **${count}** note${count === 1 ? "" : "s"} for ${targetUser?.tag ?? userId}.`) : info("No Notes", "That user had no notes to clear."));
      break;
    }

    case "help": {
      await send(new EmbedBuilder().setColor(COLORS.info).setTitle("📖 Prefix Commands  (`*`)")
        .addFields(
          { name: "🗑️ Mod — Purge", value: "`*purge <amount> [@user]`", inline: false },
          { name: "🔨 Mod — Ban / TempBan", value: "`*ban <@user> [reason]`  `*unban <id>`\n`*tempban <@user> <10m/2h/7d> [reason]`", inline: false },
          { name: "👢 Mod — Kick / Mute", value: "`*kick <@user> [reason]`\n`*mute <@user> <duration>` `*unmute <@user>`", inline: false },
          { name: "⚠️ Mod — Warnings", value: "`*warn <@user> <reason>`  `*warnings <@user>`\n`*clearwarns <@user>`  `*history <@user>`", inline: false },
          { name: "📝 Mod — Notes", value: "`*note <@user> <text>`  `*notes <@user>`\n`*clearnotes <@user>`", inline: false },
          { name: "🎭 Mod — Roles", value: "`*rolegive <@user> <@role>`\n`*roleremove <@user> <@role>`\n`*nickname <@user> [name]`", inline: false },
          { name: "📢 Mod — Announce", value: "`*announce Title | Message`", inline: false },
          { name: "🛡️ Mod — Anti-Raid", value: "`*antiraid on [days] [kick|ban]`\n`*antiraid off`  `*antiraid status`", inline: false },
          { name: "🔒 Mod — Channels", value: "`*lock [reason]`  `*unlock [reason]`\n`*slowmode <seconds>`  `*say <message>`", inline: false },
          { name: "🆓 Anyone — Fun", value: "`*8ball <question>`  `*roll [sides]`\n`*choose opt1 | opt2 | ...`  `*coinflip`", inline: false },
          { name: "🆓 Anyone — Info", value: "`*ping`  `*botinfo`  `*channelinfo`\n`*roleinfo <@role>`  `*avatar [@user]`\n`*userinfo [@user]`  `*serverinfo`", inline: false },
          { name: "🆓 Anyone — Social", value: "`*afk [reason]`  `*report <@user> <reason>`\n`*poll Question | Opt1 | Opt2 | ...`", inline: false },
        )
        .setFooter({ text: "All commands also work as /slash commands • exocrumble mod" }));
      break;
    }

    default:
      return false;
  }

  return true;
}

const handlers: Record<
  string,
  (i: ChatInputCommandInteraction) => Promise<unknown>
> = {
  lock: handleLock,
  unlock: handleUnlock,
  mute: handleMute,
  unmute: handleUnmute,
  kick: handleKick,
  ban: handleBan,
  unban: handleUnban,
  purge: handlePurge,
  warn: handleWarn,
  warnings: handleWarnings,
  clearwarns: handleClearwarns,
  slowmode: handleSlowmode,
  say: handleSay,
  userinfo: handleUserinfo,
  serverinfo: handleServerinfo,
  help: handleHelp,
  mywarnings: handleMywarnings,
  linkspam: handleLinkspam,
  modlog: handleModlog,
  tempban: handleTempban,
  note: handleNote,
  notes: handleNotes,
  avatar: handleAvatar,
  ping: handlePing,
  poll: handlePoll,
  report: handleReport,
  afk: handleAfk,
  "8ball": handleEightBall,
  roll: handleRoll,
  choose: handleChoose,
  coinflip: handleCoinflip,
  roleinfo: handleRoleinfo,
  botinfo: handleBotinfo,
  channelinfo: handleChannelinfo,
  rolegive: handleRolegive,
  roleremove: handleRoleremove,
  nickname: handleNickname,
  announce: handleAnnounce,
  history: handleHistory,
  antiraid: handleAntiraid,
  clearnotes: handleClearnotes,
};

export async function startBot() {
  const token = process.env["DISCORD_BOT_TOKEN"];
  if (!token) {
    logger.warn("DISCORD_BOT_TOKEN not set — Discord bot will not start");
    return;
  }

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.MessageContent,
    ],
  });

  client.once("ready", async (c) => {
    botClient = c;
    logger.info({ tag: c.user.tag }, "Discord bot connected");

    try {
      await c.application.commands.set(commandDefs.map((cmd) => cmd.toJSON()));
      logger.info({ count: commandDefs.length }, "Slash commands registered globally");
    } catch (err) {
      logger.error({ err }, "Failed to register slash commands");
    }

    // Tempban auto-unban loop — runs every 60 seconds
    setInterval(async () => {
      const expired = getExpiredTempBans();
      for (const tb of expired) {
        removeTempBan(tb.userId, tb.guildId);
        try {
          const guild = await c.guilds.fetch(tb.guildId);
          await guild.members.unban(tb.userId, "TempBan expired");
          void sendModLog(tb.guildId, new EmbedBuilder()
            .setColor(COLORS.success)
            .setTitle("⏰ TempBan Expired — Auto-Unbanned")
            .addFields(
              { name: "👤 User ID", value: tb.userId, inline: true },
              { name: "📋 Original Reason", value: tb.reason },
            )
            .setFooter(BOT_FOOTER)
            .setTimestamp());
        } catch { /* user may have been manually unbanned already */ }
      }
    }, 60_000);
  });

  client.on("interactionCreate", async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    const handler = handlers[interaction.commandName];
    if (!handler) return;
    try {
      await handler(interaction);
    } catch (err) {
      logger.error({ err, command: interaction.commandName }, "Command error");
      const payload = {
        embeds: [fail("Something went wrong", "An unexpected error occurred.")],
        ephemeral: true,
      };
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp(payload).catch(() => {});
      } else {
        await interaction.reply(payload).catch(() => {});
      }
    }
  });

  client.on("messageCreate", async (message: Message) => {
    if (!message.guild || message.author.bot) return;

    const member = message.member;
    const isMod = member?.permissions.has(PermissionFlagsBits.ManageMessages) ?? false;

    if (await handlePrefixCommand(message)) return;

    // AFK: if sender is AFK, clear it
    if (clearAfk(message.guild.id, message.author.id)) {
      const notice = await (message.channel as TextChannel).send({
        embeds: [new EmbedBuilder().setColor(COLORS.neutral).setTitle("👋 Welcome Back!").setDescription(`${message.author}, your AFK has been cleared.`).setFooter(BOT_FOOTER)],
      });
      setTimeout(() => notice.delete().catch(() => {}), 6000);
    }

    // AFK: notify if a mentioned user is AFK
    for (const [, user] of message.mentions.users) {
      const afk = getAfk(message.guild.id, user.id);
      if (afk) {
        const since = Math.floor(afk.since / 1000);
        const notice = await (message.channel as TextChannel).send({
          embeds: [new EmbedBuilder().setColor(COLORS.neutral).setTitle("💤 User is AFK").setDescription(`**${user.username}** is AFK: **${afk.reason}**\nSince <t:${since}:R>`).setFooter(BOT_FOOTER)],
        }).catch(() => null);
        if (notice) setTimeout(() => notice.delete().catch(() => {}), 10_000);
      }
    }

    if (!isMod) {
      const { matched, corrected, found } = checkWordFilter(message.content);
      if (matched) {
        logger.info({ words: found, userId: message.author.id }, "Word filter triggered");

        try { await message.delete(); } catch {
          logger.warn({ channelId: message.channelId }, "Word filter: could not delete message (missing Manage Messages)");
        }

        try {
          const warnMsg = await (message.channel as TextChannel).send({
            embeds: [
              new EmbedBuilder()
                .setColor(COLORS.warn)
                .setTitle("⛔  Blocked Message")
                .setDescription(`${message.author} — your message was removed for containing a **blocked word**.`)
                .addFields(
                  {
                    name: "🔤  Blocked word(s)",
                    value: found.map(w => `\`${w}\``).join("  "),
                    inline: false,
                  },
                  {
                    name: "💬  What to say instead",
                    value: `\`\`\`\n${corrected}\n\`\`\``,
                    inline: false,
                  },
                )
                .setFooter({ text: "This notice self-destructs in 10 seconds • exocrumble mod" })
                .setTimestamp(),
            ],
          });
          setTimeout(() => warnMsg.delete().catch(() => {}), 10_000);
        } catch (err) {
          logger.error({ err }, "Word filter: could not send notification");
        }
        return;
      }
    }

    const cfg = getLinkSpamConfig(message.guild.id);
    if (!cfg.enabled) return;

    const links = message.content.match(URL_REGEX);
    if (!links || links.length === 0) return;

    if (!member) return;

    if (isMod) return;

    const total = trackLinks(
      message.guild.id,
      message.author.id,
      links.length,
      cfg.windowSeconds * 1000,
    );

    if (total < cfg.threshold) return;

    resetTracker(message.guild.id, message.author.id);

    try {
      await message.author.send({
        embeds: [
          new EmbedBuilder()
            .setColor(COLORS.error)
            .setTitle(`You have been banned from ${message.guild.name}`)
            .setDescription(
              `**Reason:** Automatic ban — link spam detected (${total} links in ${cfg.windowSeconds}s).`,
            ),
        ],
      });
    } catch {
      /* DMs disabled */
    }

    try {
      await message.guild.members.ban(message.author, {
        reason: `[Auto-Mod] Link spam: ${total} links in ${cfg.windowSeconds}s`,
        deleteMessageSeconds: 86400,
      });

      const logChannel = message.channel as TextChannel;
      await logChannel.send({
        embeds: [
          new EmbedBuilder()
            .setColor(COLORS.error)
            .setTitle("🤖 Auto-Ban: Link Spam")
            .addFields(
              { name: "User", value: `${message.author} (${message.author.tag})`, inline: true },
              { name: "User ID", value: message.author.id, inline: true },
              { name: "Links detected", value: `${total} in ${cfg.windowSeconds}s`, inline: true },
            )
            .setTimestamp(),
        ],
      });

      logger.info(
        { userId: message.author.id, guild: message.guild.id, total },
        "Auto-banned for link spam",
      );
    } catch (err) {
      logger.error({ err, userId: message.author.id }, "Auto-ban failed");
    }
  });

  // ─── Anti-Raid: auto-kick/ban new accounts ──────────────────────────────────
  client.on("guildMemberAdd", async (member) => {
    try {
      const cfg = getAntiRaidConfig(member.guild.id);
      if (!cfg.enabled) return;
      const accountAgeMs = Date.now() - member.user.createdTimestamp;
      const minAgeMs = cfg.minAgeDays * 24 * 60 * 60 * 1000;
      if (accountAgeMs >= minAgeMs) return;

      const ageDays = Math.floor(accountAgeMs / (24 * 60 * 60 * 1000));
      const reason = `[Anti-Raid] Account too new (${ageDays}d old, minimum ${cfg.minAgeDays}d)`;

      try {
        await member.user.send({
          embeds: [new EmbedBuilder().setColor(COLORS.error).setTitle(`🛡️ Anti-Raid — ${member.guild.name}`).setDescription(`Your account was **${cfg.action}ned** automatically because it is only **${ageDays} day${ageDays === 1 ? "" : "s"} old**.\nPlease try again once your account is older.`).setFooter(BOT_FOOTER)],
        });
      } catch { /* DMs off */ }

      if (cfg.action === "ban") {
        await member.ban({ reason });
      } else {
        await member.kick(reason);
      }

      void sendModLog(member.guild.id, modLogEmbed({
        caseNum: nextCaseNumber(member.guild.id),
        action: cfg.action === "ban" ? "🛡️ ANTIRAID BAN" : "🛡️ ANTIRAID KICK",
        color: COLORS.error,
        targetTag: member.user.tag,
        targetId: member.user.id,
        targetAvatar: member.user.displayAvatarURL({ size: 128 }),
        moderatorTag: "exocrumble (Auto)",
        reason,
        extra: [{ name: "📅 Account Age", value: `${ageDays} days`, inline: true }, { name: "⚡ Action", value: cfg.action, inline: true }],
      }));

      logger.info({ userId: member.user.id, guild: member.guild.id, ageDays, action: cfg.action }, "Anti-raid triggered");
    } catch (err) {
      logger.error({ err, userId: member.user.id }, "Anti-raid action failed");
    }
  });

  await client.login(token);
}
