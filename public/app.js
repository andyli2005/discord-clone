// State
let currentUser = null;
let currentCommunityId = null;
let currentCommunityName = null;
let currentCommunityRole = null;
let currentTarget = null; // { type, id, jumpToMessageId? }
let currentConversation = null;
let currentChannel = null; // { id, name, isPrivate, communityId }
let channelToEdit = null;
let communityToEdit = null;
let socket = null;
let selectedDmUsers = [];
let selectedInviteUsers = [];
let selectedAddMemberUsers = [];
const userNameCache = {};
const userProfileCache = {};
let unreadChannels = new Map(); // channelId -> count
let unreadConversations = new Map(); // conversationId -> count
let readReceipts = {};
let lastLoadedMessageId = null;

// ── Auth ──

async function checkAuth() {
  try {
    const res = await fetch("/api/auth/get-session", { credentials: "include" });
    const data = await res.json();
    if (!data || !data.session) {
      window.location.href = "/login.html";
      return;
    }
    currentUser = data.user;
    // Fetch display name from profile
    try {
      var profileRes = await fetch("/api/profile", { credentials: "include" });
      if (profileRes.ok) {
        var profileData = await profileRes.json();
        document.getElementById("user-name").textContent = profileData.username && profileData.name && profileData.name !== profileData.username ? profileData.username + ' (' + profileData.name + ')' : (profileData.username || profileData.name);
        document.getElementById("user-name").style.visibility = "visible";
      }
    } catch {}
    await loadUnreadSummary();
    loadCommunities();
    loadConversations();
    connectSocket();

  } catch {
    window.location.href = "/login.html";
  }
}

// ── Unread ──

async function loadUnreadSummary() {
  try {
    const res = await fetch("/api/unread", { credentials: "include" });
    if (!res.ok) return;
    const data = await res.json();
    unreadChannels = new Map(data.channels.map(c => [c.channelId, c.unreadCount]));
    unreadConversations = new Map(data.conversations.map(c => [c.conversationId, c.unreadCount]));
  } catch {}
}

function setItemUnread(el, count) {
  const existing = el.querySelector(".unread-badge");
  if (count > 0) {
    if (existing) {
      existing.textContent = count > 99 ? "99+" : count;
    } else {
      const badge = document.createElement("span");
      badge.className = "unread-badge";
      badge.textContent = count > 99 ? "99+" : count;
      el.appendChild(badge);
    }
    el.style.color = "#f2f3f5";
    el.style.fontWeight = "600";
  } else if (existing) {
    existing.remove();
    el.style.fontWeight = "";
    el.style.color = "";
  }
}

async function markChannelRead(channelId, messageId) {
  if (!messageId) return;
  unreadChannels.delete(channelId);
  const el = document.querySelector('[data-channel-id="' + channelId + '"]');
  if (el) setItemUnread(el, 0);
  await fetch("/api/read/" + channelId, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ messageId }),
  }).catch(() => {});
}

async function markConversationRead(conversationId, messageId) {
  if (!messageId) return;
  unreadConversations.delete(conversationId);
  const el = document.querySelector('[data-conversation-id="' + conversationId + '"]');
  if (el) setItemUnread(el, 0);
  // Update local read receipt state so "Seen by you" renders immediately
  if (currentTarget && currentTarget.type === "conversation" && currentTarget.id === conversationId) {
    readReceipts[currentUser.id] = { lastReadMessageId: messageId };
    updateReadReceiptsDisplay();
  }
  await fetch("/api/read/" + conversationId, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ messageId }),
  }).catch(() => {});
}

// ── Socket.IO ──

// ── Client-side activity tracking for presence ──
var ACTIVITY_IDLE_MS = 60000; // 1 minute
var _lastActivitySent = 0;
var _activityThrottle = 30000; // send at most every 30s
var _idleTimer = null;
var _isClientActive = false;

function _onBrowserActivity() {
  var now = Date.now();
  // Send active if we haven't recently or if we were idle
  if (socket && socket.connected && (now - _lastActivitySent > _activityThrottle || !_isClientActive)) {
    socket.emit("presence:active");
    _lastActivitySent = now;
    _isClientActive = true;
  }
  // Reset idle timer
  clearTimeout(_idleTimer);
  _idleTimer = setTimeout(function() {
    if (socket && socket.connected) {
      socket.emit("presence:idle");
      _isClientActive = false;
    }
  }, ACTIVITY_IDLE_MS);
}

document.addEventListener("mousemove", _onBrowserActivity);
document.addEventListener("keydown", _onBrowserActivity);
document.addEventListener("click", _onBrowserActivity);
document.addEventListener("scroll", _onBrowserActivity, true);
document.addEventListener("visibilitychange", function() {
  if (document.hidden) {
    // Tab hidden — go idle immediately
    clearTimeout(_idleTimer);
    if (socket && socket.connected) {
      socket.emit("presence:idle");
      _isClientActive = false;
    }
  } else {
    // Tab visible again — report active
    _onBrowserActivity();
  }
});

function connectSocket() {
  socket = io({ withCredentials: true, transports: ["websocket"] });

  socket.on("connect", () => {
    var presEl = document.getElementById("user-presence");
    presEl.className = "presence-dot idle";
    presEl.style.visibility = "visible";
  });

  // Server emits "ready" after all rooms are joined — safe to trust real-time events now
  socket.on("ready", () => {
    _onBrowserActivity();
    // Refresh current view to catch any messages missed during the room-join window
    if (currentTarget) {
      const url = currentTarget.type === "channel"
        ? "/api/channels/" + currentTarget.id + "/messages"
        : "/api/conversations/" + currentTarget.id + "/messages";
      loadMessages(url);
    }
  });

  socket.on("disconnect", () => {
    document.getElementById("user-presence").className = "presence-dot offline";
  });

  socket.on("message:create", async (msg) => {
    const isActive = currentTarget &&
      ((currentTarget.type === "channel" && msg.channelId === currentTarget.id) ||
       (currentTarget.type === "conversation" && msg.conversationId === currentTarget.id));

    if (isActive) {
      if (document.getElementById("msg-" + msg.id)) return;
      await appendMessage(msg);
      scrollToBottom();
      lastLoadedMessageId = msg.id;
      if (currentTarget.type === "channel") {
        markChannelRead(currentTarget.id, msg.id);
      } else {
        markConversationRead(currentTarget.id, msg.id);
      }
    } else {
      if (msg.channelId) {
        var cnt = (unreadChannels.get(msg.channelId) || 0) + 1;
        unreadChannels.set(msg.channelId, cnt);
        var el = document.querySelector('[data-channel-id="' + msg.channelId + '"]');
        if (el) setItemUnread(el, cnt);
      } else if (msg.conversationId) {
        var cnt2 = (unreadConversations.get(msg.conversationId) || 0) + 1;
        unreadConversations.set(msg.conversationId, cnt2);
        var el2 = document.querySelector('[data-conversation-id="' + msg.conversationId + '"]');
        if (el2) setItemUnread(el2, cnt2);
        else loadConversations();
      }
    }
    // Move conversation to top of DM list
    if (msg.conversationId) {
      var convEl = document.querySelector('[data-conversation-id="' + msg.conversationId + '"]');
      var dmList = document.getElementById("dm-list");
      if (convEl && dmList && convEl !== dmList.firstChild) {
        dmList.insertBefore(convEl, dmList.firstChild);
      }
    }
  });

  socket.on("message:update", (msg) => {
    const el = document.getElementById("msg-" + msg.id);
    if (!el) return;
    const textEl = el.querySelector(".message-text");
    if (textEl) textEl.textContent = msg.content;
  });

  socket.on("message:delete", (data) => {
    const el = document.getElementById("msg-" + data.id);
    if (el) el.remove();
  });

  function applyPresenceUpdate(data) {
    if (data.userId === currentUser.id) {
      document.getElementById("user-presence").className = "presence-dot " + data.status;
    }
    const dmItem = document.getElementById("dm-presence-" + data.userId);
    if (dmItem) {
      const dot = dmItem.querySelector(".presence-dot");
      if (dot) dot.className = "presence-dot " + data.status;
      const existingIcon = dmItem.querySelector(".info-icon");
      if (data.status === "away" && data.awayMessage) {
        if (existingIcon) {
          existingIcon.title = data.awayMessage;
        } else {
          const icon = document.createElement("span");
          icon.className = "info-icon";
          icon.title = data.awayMessage;
          icon.innerHTML = "&#9432;";
          dmItem.appendChild(icon);
        }
      } else if (existingIcon) {
        existingIcon.remove();
      }
    }
    if (userProfileCache[data.userId]) {
      userProfileCache[data.userId].presence = data.status;
      if (data.status === "away") {
        userProfileCache[data.userId].isAway = true;
        userProfileCache[data.userId].awayMessage = data.awayMessage || null;
      } else {
        userProfileCache[data.userId].isAway = false;
        userProfileCache[data.userId].awayMessage = null;
      }
    }
    document.querySelectorAll(".msg-presence-" + data.userId).forEach(dot => {
      dot.className = "presence-dot-inline presence-dot msg-presence-" + data.userId + " " + data.status;
    });
    // Update member sidebar presence in-place (no API call)
    var memberEl = document.querySelector('.member-item[data-user-id="' + data.userId + '"]');
    if (memberEl) {
      var dot = memberEl.querySelector(".presence-dot-inline");
      if (dot) dot.className = "presence-dot-inline " + data.status;
      var mName = memberEl.querySelector(".member-name");
      if (mName) mName.className = data.status === "offline" ? "member-name offline" : "member-name";
      scheduleReorderMemberSidebar();
    }
  }

  socket.on("presence:update", (data) => {
    // Server emits the legacy {userId, status, ...} shape for single-user
    // updates and {updates: [...]} when coalescing many users into one event.
    if (data && Array.isArray(data.updates)) {
      for (const u of data.updates) applyPresenceUpdate(u);
    } else {
      applyPresenceUpdate(data);
    }
  });

  socket.on("membership:update", (data) => {
    if (!currentChannel) return;
    // Refresh if this channel was directly affected, or if a community membership
    // changed and we're viewing a public channel in that community
    if (data.channelId === currentChannel.id ||
        (data.communityId === currentChannel.communityId && !currentChannel.isPrivate)) {
      loadChannelMembers(currentChannel.id);
    }
  });

  socket.on("conversation:update", (data) => {
    // Update sidebar name in-place (don't reload full list to preserve order)
    var convEl = document.querySelector('[data-conversation-id="' + data.conversationId + '"]');
    if (convEl && data.name !== undefined) {
      var nameSpan = convEl.querySelector("span:not(.presence-dot):not(.unread-badge):not(.info-icon):not(.channel-gear)");
      if (nameSpan) nameSpan.textContent = data.name;
    }
    // If participants changed (no name in event), reload to get updated participant names
    if (data.name === undefined) {
      loadConversations();
    }
    // Update content header if viewing this conversation
    if (currentConversation && currentConversation.id === data.conversationId) {
      fetch("/api/conversations/" + data.conversationId, { credentials: "include" })
        .then(function(res) { return res.ok ? res.json() : null; })
        .then(function(conv) {
          if (!conv) return;
          currentConversation = conv;
          if (conv.name) {
            document.getElementById("content-title").textContent = conv.name;
          } else {
            var others = conv.participants.filter(function(p) { return p.userId !== currentUser.id; });
            Promise.all(others.map(function(p) { return getUserName(p.userId); })).then(function(names) {
              document.getElementById("content-title").textContent = names.join(", ") || "Conversation";
            });
          }
          if (conv.isGroup) loadConversationMembers(conv.id);
        });
    }
  });

  socket.on("community:update", (data) => {
    const el = document.querySelector('[data-community-id="' + data.communityId + '"]');
    if (el) {
      const nameSpan = el.querySelector("span");
      if (nameSpan) nameSpan.textContent = data.name;
    }
    if (currentCommunityId === data.communityId) {
      currentCommunityName = data.name;
    }
  });

  socket.on("community:delete", (data) => {
    // Reset view if currently in this community
    if (currentCommunityId === data.communityId) {
      currentCommunityId = null;
      currentCommunityName = null;
      currentCommunityRole = null;
      currentTarget = null;
      currentChannel = null;
      document.getElementById("content-title").textContent = "";
      document.getElementById("search-header").style.display = "none";
      document.getElementById("message-input-container").style.display = "none";
      document.getElementById("message-list").innerHTML = '<p style="color: #949ba4; text-align: center; margin-top: 40vh;">Select a channel or conversation to start messaging</p>';
    }
    loadCommunities();
  });

  socket.on("channel:create", (data) => {
    if (data.communityId === currentCommunityId) {
      loadChannels(currentCommunityId, currentCommunityName, currentCommunityRole);
    }
  });

  socket.on("channel:update", (data) => {
    const el = document.querySelector('[data-channel-id="' + data.channelId + '"]');
    if (el) {
      const nameSpan = el.querySelector("span");
      if (nameSpan) nameSpan.textContent = "# " + data.name + (data.isPrivate ? " 🔒" : "");
    }
    if (currentChannel && currentChannel.id === data.channelId) {
      currentChannel.name = data.name;
      currentChannel.isPrivate = data.isPrivate;
      document.getElementById("content-title").textContent = "# " + data.name + (data.isPrivate ? " 🔒" : "");
      // If it just became private and we're viewing it, re-open to re-check access
      openChannel(data.channelId, data.name, currentChannel.communityId, data.isPrivate);
    }
  });

  socket.on("channel:delete", (data) => {
    const el = document.querySelector('[data-channel-id="' + data.channelId + '"]');
    if (el) el.remove();
    if (currentChannel && currentChannel.id === data.channelId) {
      currentTarget = null;
      currentChannel = null;
      document.getElementById("content-title").textContent = "";
      document.getElementById("search-header").style.display = "none";
      document.getElementById("message-input-container").style.display = "none";
      document.getElementById("message-list").innerHTML = '<p style="color: #949ba4; text-align: center; margin-top: 40vh;">Select a channel or conversation to start messaging</p>';
    }
  });

  socket.on("read-receipt:update", (data) => {
    if (!currentTarget || currentTarget.type !== "conversation" || currentTarget.id !== data.conversationId) return;
    readReceipts[data.userId] = { lastReadMessageId: data.lastReadMessageId, lastReadAt: data.lastReadAt };
    updateReadReceiptsDisplay();
  });
}

// ── Modals ──

function showModal(type) {
  document.querySelectorAll(".modal-content").forEach(m => m.style.display = "none");
  const modalEl = document.getElementById("modal-" + type);
  modalEl.style.display = "block";
  document.getElementById("modal-error").classList.remove("visible");
  document.getElementById("modal-error").textContent = "";
  document.getElementById("modal-overlay").style.display = "flex";
  var modalBox = document.querySelector(".modal");
  if (type === "profile") {
    modalBox.classList.add("modal-wide");
    switchProfileTab("profile");
    loadProfile();
  } else {
    modalBox.classList.remove("modal-wide");
    modalEl.querySelectorAll("input[type=text], input[type=email], input[type=date]").forEach(el => { el.value = ""; });
    modalEl.querySelectorAll("[id$=-results], [id$=-search-results]").forEach(el => { el.innerHTML = ""; });
  }
  if (type !== "group-settings" && type !== "channel-settings" && type !== "community-settings" && type !== "profile") {
    const firstInput = document.querySelector("#modal-" + type + " input");
    if (firstInput) firstInput.focus();
  }
}

function hideModal() {
  document.getElementById("modal-overlay").style.display = "none";
}

function modalError(msg) {
  const el = document.getElementById("modal-error");
  el.textContent = msg;
  el.classList.add("visible");
}

// ── Communities ──

async function loadCommunities() {
  const res = await fetch("/api/communities", { credentials: "include" });
  const communities = await res.json();
  const list = document.getElementById("community-list");
  list.innerHTML = "";
  for (const c of communities.filter(c => c.role != null)) {
    const item = document.createElement("div");
    item.className = "sidebar-item";
    item.dataset.communityId = c.id;

    const nameSpan = document.createElement("span");
    nameSpan.textContent = c.name;
    item.appendChild(nameSpan);

    const copyBtn = document.createElement("span");
    copyBtn.className = "channel-gear";
    copyBtn.title = "Copy community ID";
    copyBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
    copyBtn.onclick = (e) => {
      e.stopPropagation();
      navigator.clipboard.writeText(c.id).then(() => {
        copyBtn.textContent = "✓";
        setTimeout(() => { copyBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>'; }, 1500);
      });
    };
    item.appendChild(copyBtn);

    item.onclick = () => {
      currentCommunityId = c.id;
      currentCommunityName = c.name;
      currentCommunityRole = c.role;
      loadChannels(c.id, c.name, c.role);
    };
    list.appendChild(item);
  }
}

function openCommunitySettings(c) {
  communityToEdit = { ...c };
  showModal("community-settings");
  document.getElementById("community-settings-title").textContent = c.name;
  document.getElementById("community-settings-name").value = c.name;
  var isOwner = c.role === "owner";
  document.getElementById("community-owner-actions").style.display = isOwner ? "block" : "none";
  document.getElementById("btn-leave-community").style.display = "inline-block";
  if (isOwner) loadCommunityMembers(c.id);
}

var _pendingRoleChanges = {};

async function loadCommunityMembers(communityId) {
  _pendingRoleChanges = {};
  var listEl = document.getElementById("community-member-list");
  var res = await fetch("/api/communities/" + communityId + "/members", { credentials: "include" });
  if (!res.ok) { listEl.innerHTML = ""; return; }
  var members = await res.json();

  listEl.innerHTML = members.map(function(m) {
    var memberLabel = m.username ? escapeHtml(m.username) + (m.name !== m.username ? ' (' + escapeHtml(m.name) + ')' : '') : escapeHtml(m.name);
    if (m.role === "owner") {
      return '<div class="community-member-row">' +
        '<span class="member-name">' + memberLabel + '</span>' +
        '<span class="role-badge owner">Owner</span>' +
      '</div>';
    }
    return '<div class="community-member-row">' +
      '<span class="member-name">' + memberLabel + '</span>' +
      '<select onchange="pendRoleChange(\'' + m.userId + '\', this.value)">' +
        '<option value="member"' + (m.role === "member" ? ' selected' : '') + '>Member</option>' +
        '<option value="admin"' + (m.role === "admin" ? ' selected' : '') + '>Admin</option>' +
      '</select>' +
    '</div>';
  }).join("");
}

function pendRoleChange(userId, role) {
  _pendingRoleChanges[userId] = role;
}

async function saveCommunityChanges() {
  if (!communityToEdit) return;

  // Save rename
  var name = document.getElementById("community-settings-name").value.trim();
  if (name && name !== communityToEdit.name) {
    var res = await fetch("/api/communities/" + communityToEdit.id, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ name: name }),
    });
    if (!res.ok) {
      var data = await res.json();
      return modalError(data.error || "Failed to rename community");
    }
    communityToEdit.name = name;
  }

  // Apply pending role changes
  for (var userId in _pendingRoleChanges) {
    var roleRes = await fetch("/api/communities/" + communityToEdit.id + "/members/" + userId, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ role: _pendingRoleChanges[userId] }),
    });
    if (!roleRes.ok) {
      var roleData = await roleRes.json();
      return modalError(roleData.error || "Failed to change role");
    }
  }

  _pendingRoleChanges = {};
  hideModal();
  loadChannels(currentCommunityId, communityToEdit.name, currentCommunityRole);
}


async function deleteCommunity() {
  if (!communityToEdit) return;
  if (!confirm('Delete "' + communityToEdit.name + '"? This will permanently delete all channels and messages.')) return;

  const res = await fetch("/api/communities/" + communityToEdit.id, {
    method: "DELETE",
    credentials: "include",
  });
  if (!res.ok && res.status !== 404) {
    const data = await res.json();
    return modalError(data.error || "Failed to delete community");
  }

  communityToEdit = null;
  hideModal();
}

async function leaveCommunity() {
  if (!communityToEdit) return;

  const res = await fetch("/api/communities/" + communityToEdit.id + "/leave", {
    method: "POST",
    credentials: "include",
  });
  if (!res.ok) {
    const data = await res.json();
    return modalError(data.error || "Failed to leave community");
  }

  var leftId = communityToEdit.id;
  if (currentCommunityId === leftId) {
    currentCommunityId = null;
    currentCommunityName = null;
    currentCommunityRole = null;
  }
  if (currentChannel && currentChannel.communityId === leftId) {
    currentChannel = null;
    currentTarget = null;
    document.getElementById("message-list").innerHTML = '<p style="color: #949ba4; text-align: center; margin-top: 40vh;">Select a channel or conversation to start messaging</p>';
    document.getElementById("message-input-container").style.display = "none";
    document.getElementById("search-header").style.display = "none";
    document.getElementById("content-title").textContent = "";
    hideMemberSidebar();
  }

  communityToEdit = null;
  hideModal();
  loadCommunities();
}

async function createCommunity() {
  const name = document.getElementById("community-name").value.trim();
  if (!name) return modalError("Name is required");

  const res = await fetch("/api/communities", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ name }),
  });
  const data = await res.json();
  if (!res.ok) return modalError(data.error || "Failed to create community");

  hideModal();
  document.getElementById("community-name").value = "";
  await loadCommunities();
  currentCommunityId = data.id;
  currentCommunityName = data.name;
  currentCommunityRole = "owner";
  loadChannels(data.id, data.name, "owner");
}

async function joinCommunity() {
  const id = document.getElementById("community-id").value.trim();
  if (!id) return modalError("Community ID is required");

  const res = await fetch("/api/communities/" + id + "/join", {
    method: "POST",
    credentials: "include",
  });
  const data = await res.json();
  if (!res.ok) return modalError(data.error || "Failed to join community");

  hideModal();
  document.getElementById("community-id").value = "";
  await loadCommunities();
  // Fetch community details to navigate to it
  const detailRes = await fetch("/api/communities/" + id, { credentials: "include" });
  if (detailRes.ok) {
    const community = await detailRes.json();
    currentCommunityId = community.id;
    currentCommunityName = community.name;
    currentCommunityRole = community.role;
    loadChannels(community.id, community.name, community.role);
  }
}

async function searchCommunities() {
  var q = document.getElementById("community-search").value.trim();
  var resultsEl = document.getElementById("community-search-results");
  if (!q) { resultsEl.innerHTML = ""; return; }

  var res = await fetch("/api/communities/search?q=" + encodeURIComponent(q), { credentials: "include" });
  if (!res.ok) return;
  var communities = await res.json();

  resultsEl.innerHTML = communities.map(function(c) {
    return '<div class="search-result-item" style="display:flex; justify-content:space-between; align-items:center; gap:8px;">' +
      '<span style="color:#f2f3f5; flex:1; min-width:0;">' + escapeHtml(c.name) + ' <span style="color:#949ba4; font-size:12px;">by ' + escapeHtml(c.ownerName) + '</span></span>' +
      (c.joined
        ? '<span style="color:#949ba4; font-size:12px; flex-shrink:0;">Joined</span>'
        : '<button class="btn btn-primary" style="padding:4px 14px; font-size:12px; flex-shrink:0; width:auto; align-self:center;" onclick="joinCommunityById(\'' + c.id + '\')">Join</button>') +
    '</div>';
  }).join("") || '<span style="color:#949ba4; font-size:13px;">No communities found</span>';
}

async function joinCommunityById(id) {
  var res = await fetch("/api/communities/" + id + "/join", {
    method: "POST",
    credentials: "include",
  });
  if (!res.ok) {
    var data = await res.json();
    return modalError(data.error || "Failed to join");
  }
  hideModal();
  await loadCommunities();
  var detailRes = await fetch("/api/communities/" + id, { credentials: "include" });
  if (detailRes.ok) {
    var community = await detailRes.json();
    currentCommunityId = community.id;
    currentCommunityName = community.name;
    currentCommunityRole = community.role;
    loadChannels(community.id, community.name, community.role);
  }
}

// ── Channels ──

async function loadChannels(communityId, communityName, role) {
  currentCommunityName = communityName;
  const res = await fetch("/api/communities/" + communityId + "/channels", { credentials: "include" });
  const channels = await res.json();
  const list = document.getElementById("community-list");
  list.innerHTML = "";

  const back = document.createElement("div");
  back.className = "sidebar-item";
  back.style.fontWeight = "600";
  back.innerHTML = "&larr; " + escapeHtml(communityName);
  back.onclick = () => { currentCommunityId = null; currentCommunityRole = null; loadCommunities(); };

  const gear = document.createElement("span");
  gear.className = "channel-gear";
  gear.style.opacity = "1";
  gear.textContent = "⚙";
  gear.onclick = (e) => {
    e.stopPropagation();
    openCommunitySettings({ id: communityId, name: communityName, role: role });
  };
  back.appendChild(gear);
  list.appendChild(back);

  if (role === "owner" || role === "admin") {
    const create = document.createElement("div");
    create.className = "sidebar-item";
    create.style.color = "#5865f2";
    create.textContent = "+ Create Channel";
    create.onclick = () => showModal("create-channel");
    list.appendChild(create);
  }

  const isAdmin = role === "owner" || role === "admin";

  for (const ch of channels) {
    const item = document.createElement("div");
    item.className = "sidebar-item";
    item.dataset.channelId = ch.id;

    const nameSpan = document.createElement("span");
    nameSpan.textContent = "# " + ch.name + (ch.isPrivate ? " 🔒" : "");
    item.appendChild(nameSpan);

    var chUnread = unreadChannels.get(ch.id) || 0;
    if (chUnread > 0) {
      setItemUnread(item, chUnread);
    }

    if (isAdmin) {
      const gear = document.createElement("span");
      gear.className = "channel-gear";
      gear.textContent = "⚙";
      gear.onclick = (e) => { e.stopPropagation(); openChannelSettings(ch); };
      item.appendChild(gear);
    }

    item.onclick = () => openChannel(ch.id, ch.name, communityId, ch.isPrivate);
    list.appendChild(item);
  }
}

async function createChannel() {
  if (!currentCommunityId) return modalError("No community selected");
  const name = document.getElementById("channel-name").value.trim();
  if (!name) return modalError("Name is required");
  const isPrivate = document.getElementById("channel-private").checked;

  const res = await fetch("/api/communities/" + currentCommunityId + "/channels", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ name, isPrivate }),
  });
  const data = await res.json();
  if (!res.ok) return modalError(data.error || "Failed to create channel");

  hideModal();
  document.getElementById("channel-private").checked = false;
  await loadChannels(currentCommunityId, currentCommunityName, currentCommunityRole);
  if (!isPrivate) openChannel(data.id, name, currentCommunityId, false);
}

var _existingChannelMemberIds = new Set();

async function openChannelSettings(channel) {
  channelToEdit = { ...channel };
  _existingChannelMemberIds = new Set();
  showModal("channel-settings");
  document.getElementById("channel-settings-title").textContent = "# " + channel.name + (channel.isPrivate ? " 🔒" : "");
  document.getElementById("channel-settings-name").value = channel.name;
  document.getElementById("channel-settings-private").checked = channel.isPrivate;
  document.getElementById("channel-settings-add-member").style.display = channel.isPrivate ? "block" : "none";
  selectedAddMemberUsers = [];
  updateSelectedAddMembers();
  // Load existing members to exclude from search
  if (channel.isPrivate) {
    var res = await fetch("/api/channels/" + channel.id + "/members", { credentials: "include" });
    if (res.ok) {
      var members = await res.json();
      _existingChannelMemberIds = new Set(members.map(function(m) { return m.userId; }));
    }
  }
}

function toggleAddMemberSection() {
  var isPrivate = document.getElementById("channel-settings-private").checked;
  document.getElementById("channel-settings-add-member").style.display = isPrivate ? "block" : "none";
}

async function saveChannelChanges() {
  if (!channelToEdit) return;

  var name = document.getElementById("channel-settings-name").value.trim();
  var isPrivate = document.getElementById("channel-settings-private").checked;

  // Save name and visibility
  var res = await fetch("/api/channels/" + channelToEdit.id, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ name: name || channelToEdit.name, isPrivate: isPrivate }),
  });
  if (!res.ok) {
    var data = await res.json();
    return modalError(data.error || "Failed to update channel");
  }

  // Add selected members
  for (var i = 0; i < selectedAddMemberUsers.length; i++) {
    var u = selectedAddMemberUsers[i];
    var memberRes = await fetch("/api/channels/" + channelToEdit.id + "/members", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ userId: u.id }),
    });
    if (!memberRes.ok) {
      var memberData = await memberRes.json();
      return modalError(memberData.error || "Failed to add " + (u.name));
    }
  }

  selectedAddMemberUsers = [];
  hideModal();
  loadChannels(currentCommunityId, currentCommunityName, currentCommunityRole);
}

async function searchUsersForAddMember() {
  const input = document.getElementById("add-member-search");
  const q = input.value.trim();
  const resultsEl = document.getElementById("add-member-results");
  if (!q) return;

  var searchUrl = "/api/users/search?q=" + encodeURIComponent(q);
  if (channelToEdit && channelToEdit.communityId) {
    searchUrl += "&communityId=" + encodeURIComponent(channelToEdit.communityId);
  }
  const res = await fetch(searchUrl, { credentials: "include" });
  const results = res.ok ? await res.json() : [];
  const u = results[0];
  if (!u) {
    resultsEl.innerHTML = '<span style="color:#f38ba8; font-size:13px;">User "' + escapeHtml(q) + '" not found</span>';
    return;
  }
  if (selectedAddMemberUsers.some(s => s.id === u.id) || _existingChannelMemberIds.has(u.id)) {
    resultsEl.innerHTML = '<span style="color:#949ba4; font-size:13px;">User already added</span>';
    return;
  }
  selectedAddMemberUsers.push(u);
  updateSelectedAddMembers();
  resultsEl.innerHTML = "";
  input.value = "";
}

function updateSelectedAddMembers() {
  const el = document.getElementById("add-member-selected");
  if (selectedAddMemberUsers.length === 0) {
    el.innerHTML = '<span style="color:#949ba4; font-style:italic;">No users selected</span>';
  } else {
    el.innerHTML = selectedAddMemberUsers.map(u =>
      '<span class="selected-user-tag">' + escapeHtml(u.name) +
      ' <button class="tag-remove" onclick="removeAddMember(\'' + u.id + '\')">&times;</button></span>'
    ).join("");
  }
}

function removeAddMember(id) {
  selectedAddMemberUsers = selectedAddMemberUsers.filter(u => u.id !== id);
  updateSelectedAddMembers();
}

async function deleteChannel() {
  if (!channelToEdit) return;
  if (!confirm('Delete "' + channelToEdit.name + '"? This will permanently delete all messages in this channel.')) return;

  const res = await fetch("/api/channels/" + channelToEdit.id, {
    method: "DELETE",
    credentials: "include",
  });
  if (!res.ok && res.status !== 404) {
    const data = await res.json();
    return modalError(data.error || "Failed to delete channel");
  }

  const deletedId = channelToEdit.id;
  const communityId = channelToEdit.communityId || currentCommunityId;
  channelToEdit = null;
  hideModal();

  if (currentChannel && currentChannel.id === deletedId) {
    currentTarget = null;
    currentChannel = null;
    document.getElementById("content-title").textContent = "";
    document.getElementById("search-header").style.display = "none";
    document.getElementById("message-input-container").style.display = "none";
    document.getElementById("message-list").innerHTML = '<p style="color: #949ba4; text-align: center; margin-top: 40vh;">Select a channel or conversation to start messaging</p>';
  }

  await loadChannels(communityId, currentCommunityName, currentCommunityRole);
}

// ── Conversations ──

async function loadConversations() {
  const res = await fetch("/api/conversations", { credentials: "include" });
  const conversations = await res.json();
  const list = document.getElementById("dm-list");
  list.innerHTML = "";
  for (const c of conversations) {
    const others = c.participants.filter(p => p.userId !== currentUser.id);
    const profiles = await Promise.all(others.map(p => getUserProfile(p.userId)));
    const item = document.createElement("div");
    item.className = "sidebar-item";
    item.dataset.conversationId = c.id;

    if (c.name) {
      // Custom group name
      item.innerHTML = '<span>' + escapeHtml(c.name) + '</span>';
    } else if (!c.isGroup && others.length === 1 && profiles[0]) {
      const presence = profiles[0].presence || "offline";
      const name = profiles[0].name || others[0].userId.slice(0, 8);
      let infoHtml = '';
      if (profiles[0].isAway && profiles[0].awayMessage) {
        infoHtml = '<span class="info-icon" title="' + escapeHtml(profiles[0].awayMessage) + '">&#9432;</span>';
      }
      item.innerHTML = '<span class="presence-dot ' + presence + '" style="width:8px;height:8px;display:inline-block;margin-right:6px;flex-shrink:0;"></span>' +
        '<span>' + escapeHtml(name) + '</span>' + infoHtml;
      item.id = "dm-presence-" + others[0].userId;
    } else {
      const names = profiles.map(p => p.name || "?");
      item.innerHTML = '<span>' + escapeHtml(names.length > 0 ? names.join(", ") : "Self") + '</span>';
    }

    if (c.isGroup) {
      const gear = document.createElement("span");
      gear.className = "channel-gear";
      gear.textContent = "⚙";
      gear.onclick = (e) => { e.stopPropagation(); openGroupSettings(c); };
      item.appendChild(gear);
    }

    var convUnread = unreadConversations.get(c.id) || 0;
    if (convUnread > 0) {
      setItemUnread(item, convUnread);
    }

    item.onclick = () => openConversation(c.id);
    list.appendChild(item);
  }
}

async function searchUsers() {
  const input = document.getElementById("dm-username-search");
  const q = input.value.trim();
  const resultsEl = document.getElementById("dm-search-results");
  if (!q) return;

  const res = await fetch("/api/users/search?q=" + encodeURIComponent(q), { credentials: "include" });
  const results = res.ok ? await res.json() : [];
  const u = results.find(function(r) { return r.id !== currentUser.id; });
  if (!u) {
    resultsEl.innerHTML = '<span style="color:#f38ba8; font-size:13px;">User "' + escapeHtml(q) + '" not found</span>';
    return;
  }
  if (selectedDmUsers.some(s => s.id === u.id)) {
    resultsEl.innerHTML = '<span style="color:#949ba4; font-size:13px;">User already added</span>';
    return;
  }
  selectedDmUsers.push(u);
  updateSelectedUsers();
  resultsEl.innerHTML = "";
  input.value = "";
}

function updateSelectedUsers() {
  const el = document.getElementById("dm-selected-users");
  if (selectedDmUsers.length === 0) {
    el.innerHTML = '<span style="color:#949ba4; font-style:italic;">No users selected</span>';
  } else {
    el.innerHTML = selectedDmUsers.map(u =>
      '<span class="selected-user-tag">' +
      escapeHtml(u.name) +
      ' <button class="tag-remove" onclick="removeSelectedUser(\'' + u.id + '\')">&times;</button></span>'
    ).join("");
  }
  // Only show group checkbox when exactly 1 user selected
  document.getElementById("dm-is-group").parentElement.parentElement.style.display = selectedDmUsers.length === 1 ? "block" : "none";
}

function removeSelectedUser(id) {
  selectedDmUsers = selectedDmUsers.filter(u => u.id !== id);
  updateSelectedUsers();
}

async function createConversation() {
  if (selectedDmUsers.length === 0) return modalError("Select at least one user");
  const participantIds = selectedDmUsers.map(u => u.id);

  const res = await fetch("/api/conversations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ participantIds, isGroup: participantIds.length > 1 || document.getElementById("dm-is-group").checked }),
  });
  const data = await res.json();
  if (!res.ok) return modalError(data.error || "Failed to create conversation");

  hideModal();
  selectedDmUsers = [];
  updateSelectedUsers();
  document.getElementById("dm-username-search").value = "";
  loadConversations();
  openConversation(data.id);
}

var groupToEdit = null;

async function openGroupSettings(c) {
  var res = await fetch("/api/conversations/" + c.id, { credentials: "include" });
  if (res.ok) {
    groupToEdit = await res.json();
  } else {
    groupToEdit = c;
  }
  selectedGroupInviteUsers = [];
  showModal("group-settings");
  var nameInput = document.getElementById("group-name-input");
  if (groupToEdit.name) {
    nameInput.value = groupToEdit.name;
  } else {
    var others = (groupToEdit.participants || []).filter(function(p) { return p.userId !== currentUser.id; });
    Promise.all(others.map(function(p) { return getUserName(p.userId); })).then(function(names) {
      nameInput.value = names.join(", ") || "";
    });
  }
  updateGroupInviteSelected();
}

async function saveGroupChanges() {
  if (!groupToEdit) return;

  // Save name
  var name = document.getElementById("group-name-input").value.trim();
  await fetch("/api/conversations/" + groupToEdit.id, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ name: name || null }),
  });

  // Add selected users
  for (var i = 0; i < selectedGroupInviteUsers.length; i++) {
    var u = selectedGroupInviteUsers[i];
    var res = await fetch("/api/conversations/" + groupToEdit.id + "/invite", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ userId: u.id }),
    });
    if (!res.ok) {
      var data = await res.json();
      return modalError(data.error || "Failed to add " + u.name);
    }
  }

  selectedGroupInviteUsers = [];
  updateGroupInviteSelected();
  hideModal();
}

var selectedGroupInviteUsers = [];

async function searchUsersForGroupInvite() {
  var input = document.getElementById("group-invite-search");
  var q = input.value.trim();
  var resultsEl = document.getElementById("group-invite-results");
  if (!q) return;

  var res = await fetch("/api/users/search?q=" + encodeURIComponent(q), { credentials: "include" });
  var results = res.ok ? await res.json() : [];
  var u = results[0];
  if (!u) {
    resultsEl.innerHTML = '<span style="color:#f38ba8; font-size:13px;">User "' + escapeHtml(q) + '" not found</span>';
    return;
  }

  var participantIds = new Set();
  if (groupToEdit && groupToEdit.participants) {
    groupToEdit.participants.forEach(function(p) { participantIds.add(p.userId); });
  }
  var selectedIds = new Set(selectedGroupInviteUsers.map(function(s) { return s.id; }));

  if (participantIds.has(u.id) || selectedIds.has(u.id)) {
    resultsEl.innerHTML = '<span style="color:#949ba4; font-size:13px;">User already added</span>';
    return;
  }
  selectGroupInviteUser(u.id, u.name);
  resultsEl.innerHTML = "";
  input.value = "";
}

function selectGroupInviteUser(id, name) {
  if (selectedGroupInviteUsers.some(function(u) { return u.id === id; })) return;
  selectedGroupInviteUsers.push({ id: id, name: name });
  updateGroupInviteSelected();
  document.getElementById("group-invite-search").value = "";
  document.getElementById("group-invite-results").innerHTML = "";
}

function removeGroupInviteUser(id) {
  selectedGroupInviteUsers = selectedGroupInviteUsers.filter(function(u) { return u.id !== id; });
  updateGroupInviteSelected();
}

function updateGroupInviteSelected() {
  var el = document.getElementById("group-invite-selected");
  if (selectedGroupInviteUsers.length === 0) {
    el.innerHTML = '<span style="color:#949ba4; font-style:italic;">No users selected</span>';
  } else {
    el.innerHTML = selectedGroupInviteUsers.map(function(u) {
      return '<span class="selected-user-tag">' + escapeHtml(u.name) +
        ' <button class="tag-remove" onclick="removeGroupInviteUser(\'' + u.id + '\')">&times;</button></span>';
    }).join("");
  }
}


async function leaveGroupFromSettings() {
  if (!groupToEdit) return;
  var res = await fetch("/api/conversations/" + groupToEdit.id + "/leave", {
    method: "POST",
    credentials: "include",
  });
  if (!res.ok) {
    var data = await res.json();
    return modalError(data.error || "Failed to leave group");
  }

  if (currentConversation && currentConversation.id === groupToEdit.id) {
    currentConversation = null;
    currentTarget = null;
    document.getElementById("message-list").innerHTML = '<p style="color: #949ba4; text-align: center; margin-top: 40vh;">Select a channel or conversation to start messaging</p>';
    document.getElementById("message-input-container").style.display = "none";
    document.getElementById("content-title").textContent = "";
    document.getElementById("conversation-actions").style.display = "none";
    hideMemberSidebar();
  }

  groupToEdit = null;
  hideModal();
  loadConversations();
}

async function openInviteModal() {
  selectedInviteUsers = [];
  updateSelectedInviteUsers();
  document.getElementById("invite-search").value = "";
  document.getElementById("invite-search-results").innerHTML = "";
  showModal("invite-conversation");
}

async function searchUsersForInvite() {
  const input = document.getElementById("invite-search");
  const q = input.value.trim();
  const resultsEl = document.getElementById("invite-search-results");
  if (!q) return;

  const res = await fetch("/api/users/search?q=" + encodeURIComponent(q), { credentials: "include" });
  const results = res.ok ? await res.json() : [];
  const u = results[0];
  if (!u) {
    resultsEl.innerHTML = '<span style="color:#f38ba8; font-size:13px;">User "' + escapeHtml(q) + '" not found</span>';
    return;
  }
  if ((currentConversation && currentConversation.participants.some(p => p.userId === u.id)) ||
      selectedInviteUsers.some(s => s.id === u.id)) {
    resultsEl.innerHTML = '<span style="color:#949ba4; font-size:13px;">User already added</span>';
    return;
  }
  selectedInviteUsers.push(u);
  updateSelectedInviteUsers();
  resultsEl.innerHTML = "";
  input.value = "";
}

function updateSelectedInviteUsers() {
  const el = document.getElementById("invite-selected");
  if (selectedInviteUsers.length === 0) {
    el.innerHTML = '<span style="color:#949ba4; font-style:italic;">No users selected</span>';
  } else {
    el.innerHTML = selectedInviteUsers.map(u =>
      '<span class="selected-user-tag">' + escapeHtml(u.name) +
      ' <button class="tag-remove" onclick="removeInviteUser(\'' + u.id + '\')">&times;</button></span>'
    ).join("");
  }
}

function removeInviteUser(id) {
  selectedInviteUsers = selectedInviteUsers.filter(u => u.id !== id);
  updateSelectedInviteUsers();
}

async function confirmInvite() {
  if (!currentTarget || currentTarget.type !== "conversation") return;
  if (selectedInviteUsers.length === 0) return modalError("Select at least one user");
  for (const u of selectedInviteUsers) {
    const res = await fetch("/api/conversations/" + currentTarget.id + "/invite", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ userId: u.id }),
    });
    if (!res.ok) {
      const data = await res.json();
      return modalError(data.error || "Failed to invite user");
    }
  }
  hideModal();
  selectedInviteUsers = [];
  loadConversations();
}

async function leaveConversation() {
  if (!currentTarget || currentTarget.type !== "conversation") return;
  if (!confirm("Leave this conversation? If you are the last participant, the conversation and all its history will be permanently deleted.")) return;

  const res = await fetch("/api/conversations/" + currentTarget.id + "/leave", {
    method: "POST",
    credentials: "include",
  });
  if (!res.ok) {
    const data = await res.json();
    alert(data.error || "Failed to leave conversation");
    return;
  }
  currentTarget = null;
  currentConversation = null;
  document.getElementById("content-title").textContent = "";
  document.getElementById("search-header").style.display = "none";
  document.getElementById("message-input-container").style.display = "none";
  document.getElementById("message-list").innerHTML = '<p style="color: #949ba4; text-align: center; margin-top: 40vh;">Select a channel or conversation to start messaging</p>';
  document.querySelectorAll(".read-receipt-names").forEach(el => el.remove());
  document.getElementById("conversation-actions").style.display = "none";
  loadConversations();
}

// ── Messages ──

function setActiveSidebarItem(selector) {
  document.querySelectorAll(".sidebar-item.active").forEach(el => el.classList.remove("active"));
  const el = document.querySelector(selector);
  if (el) el.classList.add("active");
}

async function openChannel(channelId, name, communityId, isPrivate, jumpToMessageId = null) {
  clearSearch();
  setActiveSidebarItem('[data-channel-id="' + channelId + '"]');
  currentTarget = { type: "channel", id: channelId, jumpToMessageId };
  currentChannel = { id: channelId, name, isPrivate: !!isPrivate, communityId };
  currentConversation = null;
  readReceipts = {};

  await fetch("/api/channels/" + channelId + "/join", {
    method: "POST",
    credentials: "include",
  });

  document.getElementById("content-title").textContent = "# " + name + (isPrivate ? " 🔒" : "");
  document.getElementById("search-header").style.display = "none";
  document.getElementById("message-input-container").style.display = "none";
  document.querySelectorAll(".read-receipt-names").forEach(el => el.remove());
  document.getElementById("conversation-actions").style.display = "none";
  const accessible = await loadMessages("/api/channels/" + channelId + "/messages");
  if (accessible === false) {
    document.getElementById("message-list").innerHTML =
      '<p style="color: #949ba4; text-align: center; margin-top: 40vh;">🔒 <strong>' +
      escapeHtml(name) +
      '</strong> is a private channel. You need to be granted access by an admin.</p>';
    return;
  }
  document.getElementById("search-header").style.display = "flex";
  document.getElementById("message-input-container").style.display = "block";
  document.getElementById("message-input").placeholder = "Message # " + name;
  if (lastLoadedMessageId) markChannelRead(channelId, lastLoadedMessageId);
  document.getElementById("message-input").focus();
  loadChannelMembers(channelId);
}

async function openConversation(conversationId, jumpToMessageId = null) {
  clearSearch();
  setActiveSidebarItem('[data-conversation-id="' + conversationId + '"]');
  currentTarget = { type: "conversation", id: conversationId, jumpToMessageId };
  currentChannel = null;
  readReceipts = {};

  const convRes = await fetch("/api/conversations/" + conversationId, { credentials: "include" });
  if (convRes.ok) {
    currentConversation = await convRes.json();
    const others = currentConversation.participants.filter(p => p.userId !== currentUser.id);
    const names = await Promise.all(others.map(p => getUserName(p.userId)));
    document.getElementById("content-title").textContent = names.join(", ") || "Conversation";
  } else {
    currentConversation = null;
    document.getElementById("content-title").textContent = "Conversation";
  }

  document.getElementById("search-header").style.display = "flex";
  document.getElementById("message-input-container").style.display = "block";
  document.getElementById("message-input").placeholder = "Type a message...";

  document.getElementById("conversation-actions").style.display = "none";
  const isGroup = currentConversation && currentConversation.isGroup;

  await loadMessages("/api/conversations/" + conversationId + "/messages");
  if (lastLoadedMessageId) markConversationRead(conversationId, lastLoadedMessageId);

  // Show member sidebar for group DMs, hide for 1-on-1
  if (isGroup) {
    loadConversationMembers(conversationId);
  } else {
    hideMemberSidebar();
  }

  try {
    const rrRes = await fetch("/api/conversations/" + conversationId + "/read-receipts", { credentials: "include" });
    if (rrRes.ok) {
      const rrData = await rrRes.json();
      readReceipts = {};
      for (const rr of rrData) {
        readReceipts[rr.userId] = { lastReadMessageId: rr.lastReadMessageId, lastReadAt: rr.lastReadAt };
      }
      // Always reflect that the current user just read the latest message
      if (lastLoadedMessageId) {
        readReceipts[currentUser.id] = { lastReadMessageId: lastLoadedMessageId };
      }
      updateReadReceiptsDisplay();
    }
  } catch {}

  document.getElementById("message-input").focus();
}

async function updateReadReceiptsDisplay() {
  // Clear existing indicators
  document.querySelectorAll(".read-receipt-names").forEach(el => el.remove());
  if (!currentConversation) return;

  // For each participant, find the most recent message they read that they didn't author
  const byElement = {};
  for (const p of currentConversation.participants) {
    const rr = readReceipts[p.userId];
    if (!rr || !rr.lastReadMessageId) continue;

    let msgEl = document.getElementById("msg-" + rr.lastReadMessageId);
    if (!msgEl) continue;

    // If the last read message was authored by this participant, walk back to the
    // most recent preceding message they didn't write
    while (msgEl && msgEl.dataset.authorId === p.userId) {
      msgEl = msgEl.previousElementSibling;
    }
    if (!msgEl) continue;

    const key = msgEl.id;
    if (!byElement[key]) byElement[key] = [];
    byElement[key].push(p.userId === currentUser.id ? "you" : await getUserName(p.userId));
  }

  for (const [elId, names] of Object.entries(byElement)) {
    const msgEl = document.getElementById(elId);
    if (!msgEl) continue;
    const indicator = document.createElement("div");
    indicator.className = "read-receipt-names";
    indicator.textContent = "Seen by " + names.join(", ");
    msgEl.appendChild(indicator);
  }
}

var _oldestMessageTime = null;
var _loadingOlder = false;
var _hasMoreMessages = true;
var _currentMessagesUrl = null;

async function loadMessages(url) {
  lastLoadedMessageId = null;
  _oldestMessageTime = null;
  _hasMoreMessages = true;
  _currentMessagesUrl = url;
  const res = await fetch(url, { credentials: "include" });
  const list = document.getElementById("message-list");
  if (!res.ok) {
    document.getElementById("message-input-container").style.display = "none";
    return false;
  }
  const messages = await res.json();
  list.innerHTML = "";

  // messages are newest-first from API; capture newest ID before reversing for display
  if (messages.length > 0) {
    lastLoadedMessageId = messages[0].id;
    _oldestMessageTime = messages[messages.length - 1].createdAt;
  }
  if (messages.length < 50) _hasMoreMessages = false;

  for (const msg of messages.reverse()) {
    await appendMessage(msg);
  }

  // Jump to specific message if requested
  if (currentTarget && currentTarget.jumpToMessageId) {
    const targetEl = document.getElementById("msg-" + currentTarget.jumpToMessageId);
    if (targetEl) {
      targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
      targetEl.style.backgroundColor = "#3d3e45";
      setTimeout(() => { targetEl.style.backgroundColor = ""; }, 2000);
    } else {
      scrollToBottom();
    }
    currentTarget.jumpToMessageId = null;
  } else {
    scrollToBottom();
  }
}

async function loadOlderMessages() {
  if (_loadingOlder || !_hasMoreMessages || !_currentMessagesUrl || !_oldestMessageTime) return;
  _loadingOlder = true;

  var url = _currentMessagesUrl + "?before=" + encodeURIComponent(_oldestMessageTime);
  var res = await fetch(url, { credentials: "include" });
  if (!res.ok) { _loadingOlder = false; return; }

  var messages = await res.json();
  if (messages.length < 50) _hasMoreMessages = false;
  if (messages.length === 0) { _loadingOlder = false; return; }

  _oldestMessageTime = messages[messages.length - 1].createdAt;

  var list = document.getElementById("message-list");
  var prevScrollHeight = list.scrollHeight;

  // Prepend older messages (API returns newest-first, reverse for display)
  var frag = document.createDocumentFragment();
  var tempDiv = document.createElement("div");
  for (var i = messages.length - 1; i >= 0; i--) {
    var msg = messages[i];
    var profile = await getUserProfile(msg.authorId);
    var name = profile.name || "Unknown";
    var displayAuthor = profile.username ? escapeHtml(profile.username) + (name !== profile.username ? ' (' + escapeHtml(name) + ')' : '') : escapeHtml(name);
    var initial = name.charAt(0).toUpperCase();
    var avatarHtml;
    if (profile.avatarUrl) {
      avatarHtml = '<div class="avatar-wrap">' +
        '<img class="message-avatar" src="' + escapeHtml(profile.avatarUrl) + '" alt="' + initial + '" onerror="this.outerHTML=\'<div class=message-avatar>' + initial + '</div>\'">' +
        '<span class="presence-dot-inline msg-presence-' + msg.authorId + ' ' + (profile.presence || 'offline') + '"></span></div>';
    } else {
      avatarHtml = '<div class="avatar-wrap">' +
        '<div class="message-avatar">' + initial + '</div>' +
        '<span class="presence-dot-inline msg-presence-' + msg.authorId + ' ' + (profile.presence || 'offline') + '"></span></div>';
    }
    var attachHtml = renderAttachments(msg.attachments);
    var html = '<div class="message" id="msg-' + msg.id + '" data-author-id="' + msg.authorId + '">' +
      avatarHtml +
      '<div class="message-body">' +
        '<div class="message-header">' +
          '<span class="message-author">' + displayAuthor + '</span>' +
          '<span class="message-time">' + new Date(msg.createdAt).toLocaleString() + '</span>' +
        '</div>' +
        '<div class="message-content">' + escapeHtml(msg.content || "") + '</div>' +
        attachHtml +
      '</div>' +
    '</div>';
    tempDiv.innerHTML = html;
    frag.appendChild(tempDiv.firstChild);
  }

  list.insertBefore(frag, list.firstChild);

  // Maintain scroll position
  list.scrollTop = list.scrollHeight - prevScrollHeight;
  _loadingOlder = false;
}

document.getElementById("message-list").addEventListener("scroll", function() {
  if (this.scrollTop < 100) {
    loadOlderMessages();
  }
});

async function appendMessage(msg) {
  const list = document.getElementById("message-list");
  const div = document.createElement("div");
  div.className = "message";
  div.id = "msg-" + msg.id;
  div.dataset.authorId = msg.authorId;

  const profile = await getUserProfile(msg.authorId);
  const authorName = profile.name || msg.authorId.slice(0, 8);
  const displayAuthorName = profile.username ? escapeHtml(profile.username) + (authorName !== profile.username ? ' (' + escapeHtml(authorName) + ')' : '') : escapeHtml(authorName);
  const initial = authorName[0].toUpperCase();
  const time = new Date(msg.createdAt).toLocaleTimeString();
  const presenceClass = profile.presence || "offline";

  let avatarHtml;
  if (profile.avatarUrl) {
    avatarHtml = '<div class="avatar-wrap">' +
      '<img class="message-avatar" src="' + escapeHtml(profile.avatarUrl) + '" alt="' + initial + '" onerror="this.outerHTML=\'<div class=message-avatar>' + initial + '</div>\'">' +
      '<span class="presence-dot-inline presence-dot msg-presence-' + msg.authorId + ' ' + presenceClass + '"></span>' +
      '</div>';
  } else {
    avatarHtml = '<div class="avatar-wrap">' +
      '<div class="message-avatar">' + initial + '</div>' +
      '<span class="presence-dot-inline presence-dot msg-presence-' + msg.authorId + ' ' + presenceClass + '"></span>' +
      '</div>';
  }

  const isOwn = currentUser && msg.authorId === currentUser.id;
  div.innerHTML =
    avatarHtml +
    '<div class="message-content">' +
      '<div class="message-header">' +
        '<span class="message-author">' + displayAuthorName + '</span>' +
        '<span class="message-timestamp">' + time + '</span>' +
        (isOwn ? '<span class="message-actions">' +
          '<a href="#" onclick="editMessage(\'' + msg.id + '\'); return false;">edit</a> ' +
          '<a href="#" onclick="deleteMessage(\'' + msg.id + '\'); return false;">delete</a>' +
        '</span>' : '') +
      '</div>' +
      '<div class="message-text">' + escapeHtml(msg.content) + '</div>' +
      renderAttachments(msg.attachments) +
    '</div>';

  list.appendChild(div);
}

function renderAttachments(attachments) {
  if (!attachments || attachments.length === 0) return '';
  return '<div class="message-attachments">' +
    attachments.map(a =>
      '<a href="/api/uploads/' + escapeHtml(a.fileKey) + '" target="_blank">' +
        '<img src="/api/uploads/' + escapeHtml(a.fileKey) + '" alt="' + escapeHtml(a.fileName) + '">' +
      '</a>'
    ).join('') +
  '</div>';
}

function editMessage(messageId) {
  const el = document.getElementById("msg-" + messageId);
  if (!el) return;
  const textEl = el.querySelector(".message-text");
  if (textEl.querySelector("textarea")) return; // already editing
  const originalText = textEl.textContent;

  const actionsEl = el.querySelector(".message-actions");
  actionsEl.style.opacity = "0";
  actionsEl.style.pointerEvents = "none";

  const textarea = document.createElement("textarea");
  textarea.className = "message-edit-input";
  textarea.value = originalText;
  textEl.textContent = "";
  textEl.appendChild(textarea);
  textarea.style.height = "0";
  textarea.style.height = textarea.scrollHeight + "px";
  textarea.focus();
  textarea.setSelectionRange(textarea.value.length, textarea.value.length);

  async function save() {
    const newText = textarea.value.trim();
    cleanup();
    if (!newText || newText === originalText) {
      textEl.textContent = originalText;
      return;
    }
    textEl.textContent = newText;
    await fetch("/api/messages/" + messageId, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ content: newText }),
    });
  }

  function cancel() {
    cleanup();
    textEl.textContent = originalText;
  }

  let done = false;
  function cleanup() {
    done = true;
    actionsEl.style.opacity = "";
    actionsEl.style.pointerEvents = "";
  }

  textarea.addEventListener("input", () => {
    textarea.style.height = "0";
    textarea.style.height = textarea.scrollHeight + "px";
  });

  textarea.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); save(); }
    if (e.key === "Escape") cancel();
  });

  textarea.addEventListener("blur", () => { if (!done) cancel(); });
}

async function deleteMessage(messageId) {
  await fetch("/api/messages/" + messageId, {
    method: "DELETE",
    credentials: "include",
  });
}

// ── Member Sidebar ──

var _memberSidebarUrl = null;
var _memberSidebarOffset = 0;
var _memberSidebarTotal = 0;
var _memberSidebarLoading = false;
var _memberSidebarIsChannel = false;

async function loadChannelMembers(channelId) {
  _memberSidebarIsChannel = true;
  _memberSidebarUrl = "/api/channels/" + channelId + "/members";
  _memberSidebarOffset = 0;
  _memberSidebarTotal = 0;
  await loadMemberSidebar(true);
}

async function loadConversationMembers(conversationId) {
  _memberSidebarIsChannel = false;
  _memberSidebarUrl = "/api/conversations/" + conversationId + "/members";
  _memberSidebarOffset = 0;
  _memberSidebarTotal = 0;
  await loadMemberSidebar(true);
}

async function loadMemberSidebar(reset) {
  if (_memberSidebarLoading || !_memberSidebarUrl) return;
  _memberSidebarLoading = true;

  var sidebar = document.getElementById("member-sidebar");
  var list = document.getElementById("member-list");

  var fetchUrl = _memberSidebarUrl;
  if (_memberSidebarIsChannel) {
    fetchUrl += "?limit=50&offset=" + _memberSidebarOffset;
  }

  var res = await fetch(fetchUrl, { credentials: "include" });
  if (!res.ok) {
    sidebar.style.display = "none";
    _memberSidebarLoading = false;
    return;
  }

  var data = await res.json();

  // Channel endpoint returns { members, total }, conversation returns array
  var members, total;
  if (Array.isArray(data)) {
    members = data;
    total = data.length;
  } else {
    members = data.members;
    total = data.total;
  }

  _memberSidebarTotal = total;

  if (reset) {
    list.innerHTML = "";
    // Remove old scroll listener
    list.removeEventListener("scroll", onMemberListScroll);
    list.addEventListener("scroll", onMemberListScroll);
  }

  for (var i = 0; i < members.length; i++) {
    var div = document.createElement("div");
    div.innerHTML = renderMemberItem(members[i]);
    list.appendChild(div.firstChild);
  }

  _memberSidebarOffset += members.length;
  _memberSidebarLoading = false;

  // Rebuild section labels
  reorderMemberSidebar();
  sidebar.style.display = "flex";
}

function onMemberListScroll() {
  var list = document.getElementById("member-list");
  if (!list || !_memberSidebarIsChannel) return;
  if (_memberSidebarOffset >= _memberSidebarTotal) return;
  if (list.scrollTop + list.clientHeight >= list.scrollHeight - 50) {
    loadMemberSidebar(false);
  }
}

function renderMemberItem(member) {
  var name = member.name || "Unknown";
  var initial = name.charAt(0).toUpperCase();
  var avatarHtml;
  if (member.avatarUrl) {
    avatarHtml = '<img src="' + escapeHtml(member.avatarUrl) + '" alt="' + initial + '" onerror="this.outerHTML=\'<div class=initial>' + initial + '</div>\'">';
  } else {
    avatarHtml = '<div class="initial">' + initial + '</div>';
  }

  var presence = member.presence || "offline";
  var nameClass = presence === "offline" ? "member-name offline" : "member-name";

  return '<div class="member-item" data-user-id="' + member.userId + '">' +
    '<div class="member-avatar">' +
      avatarHtml +
      '<span class="presence-dot-inline ' + presence + '"></span>' +
    '</div>' +
    '<span class="' + nameClass + '">' + (member.username ? escapeHtml(member.username) + (name !== member.username ? ' (' + escapeHtml(name) + ')' : '') : escapeHtml(name)) + '</span>' +
  '</div>';
}

var _reorderTimer = null;
function scheduleReorderMemberSidebar() {
  if (_reorderTimer) return;
  _reorderTimer = setTimeout(function() {
    _reorderTimer = null;
    reorderMemberSidebar();
  }, 300);
}

function reorderMemberSidebar() {
  var list = document.getElementById("member-list");
  if (!list || list.style.display === "none") return;
  var items = Array.from(list.querySelectorAll(".member-item"));
  if (items.length === 0) return;

  var order = { online: 0, idle: 1, away: 2, offline: 3 };
  function getPresence(el) {
    var dot = el.querySelector(".presence-dot-inline");
    if (!dot) return "offline";
    var classes = dot.className.split(" ");
    for (var i = 0; i < classes.length; i++) {
      if (order.hasOwnProperty(classes[i])) return classes[i];
    }
    return "offline";
  }

  items.sort(function(a, b) { return (order[getPresence(a)] || 4) - (order[getPresence(b)] || 4); });

  var onlineItems = items.filter(function(el) { return getPresence(el) !== "offline"; });
  var offlineItems = items.filter(function(el) { return getPresence(el) === "offline"; });

  list.innerHTML = "";
  if (onlineItems.length > 0) {
    var onLabel = document.createElement("div");
    onLabel.className = "member-section-label";
    onLabel.textContent = "Online \u2014 " + onlineItems.length;
    list.appendChild(onLabel);
    onlineItems.forEach(function(el) { list.appendChild(el); });
  }
  if (offlineItems.length > 0) {
    var offLabel = document.createElement("div");
    offLabel.className = "member-section-label";
    offLabel.textContent = "Offline \u2014 " + offlineItems.length;
    list.appendChild(offLabel);
    offlineItems.forEach(function(el) { list.appendChild(el); });
  }
}

function hideMemberSidebar() {
  document.getElementById("member-sidebar").style.display = "none";
  document.getElementById("member-list").innerHTML = "";
}

// ── Profile ──

async function loadProfile() {
  clearAvatarError();
  loadAccountSettings();
  const res = await fetch("/api/profile", { credentials: "include" });
  if (!res.ok) return;
  const data = await res.json();
  document.getElementById("profile-display-name").value = data.name || "";
  document.getElementById("profile-away").checked = data.isAway || false;
  document.getElementById("profile-away-message").value = data.awayMessage || "";
  toggleAwayMessage();

  const preview = document.getElementById("profile-avatar-preview");
  const removeBtn = document.getElementById("btn-remove-avatar");
  const name = data.name || "?";
  const initial = name.charAt(0).toUpperCase();
  if (data.avatarUrl) {
    preview.innerHTML = '<img src="' + escapeHtml(data.avatarUrl) + '" style="width:96px;height:96px;border-radius:50%;object-fit:cover;display:block;margin:0 auto;">';
    removeBtn.style.display = "inline-block";
  } else {
    preview.innerHTML = '<div style="width:96px;height:96px;border-radius:50%;background:#5865f2;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:600;font-size:36px;margin:0 auto;">' + initial + '</div>';
    removeBtn.style.display = "none";
  }
  document.getElementById("profile-avatar-file").value = "";
}

function avatarError(msg) {
  const el = document.getElementById("avatar-error");
  el.textContent = msg;
  el.style.display = "block";
}

function clearAvatarError() {
  const el = document.getElementById("avatar-error");
  el.textContent = "";
  el.style.display = "none";
}

var ALLOWED_AVATAR_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
var MAX_AVATAR_SIZE = 512 * 1024;

var _pendingAvatarRemove = false;

function previewSelectedAvatar() {
  clearAvatarError();
  var fileInput = document.getElementById("profile-avatar-file");
  var file = fileInput.files[0];
  if (!file) return;

  if (!ALLOWED_AVATAR_TYPES.has(file.type)) {
    fileInput.value = "";
    return avatarError("Only .jpeg, .png, .gif, and .webp files are allowed");
  }
  if (file.size > MAX_AVATAR_SIZE) {
    fileInput.value = "";
    return avatarError("Selected image is too large");
  }

  _pendingAvatarRemove = false;
  var url = URL.createObjectURL(file);
  var preview = document.getElementById("profile-avatar-preview");
  preview.innerHTML = '<img src="' + url + '" style="width:96px;height:96px;border-radius:50%;object-fit:cover;display:block;margin:0 auto;">';
  document.getElementById("btn-remove-avatar").style.display = "inline-block";
}

function toggleAwayMessage() {
  const checked = document.getElementById("profile-away").checked;
  document.getElementById("away-message-group").style.display = checked ? "block" : "none";
}

async function saveProfileChanges() {
  clearAvatarError();
  var statusEl = document.getElementById("profile-save-status");
  statusEl.textContent = "";

  var newName = document.getElementById("profile-display-name").value.trim();

  // Save display name
  var res = await fetch("/api/profile", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ name: newName }),
  });
  var data = await res.json();
  if (!res.ok) return modalError(data.error || "Failed to save profile");

  // Upload avatar if a new file was selected
  var fileInput = document.getElementById("profile-avatar-file");
  var file = fileInput.files[0];
  if (file) {
    var formData = new FormData();
    formData.append("avatar", file);
    var avatarRes;
    try {
      avatarRes = await fetch("/api/profile/avatar", {
        method: "POST",
        credentials: "include",
        body: formData,
      });
    } catch {
      return avatarError("Upload failed");
    }
    var avatarData = await avatarRes.json();
    if (!avatarRes.ok) return avatarError(avatarData.error || "Failed to upload avatar");
  }

  // Remove avatar if pending
  if (_pendingAvatarRemove) {
    await fetch("/api/profile/avatar", { method: "DELETE", credentials: "include" });
    _pendingAvatarRemove = false;
  }

  // Update sidebar with new display label (username stays fixed, display name may have changed)
  var sidebarLabel = data.username && data.name && data.name !== data.username ? data.username + ' (' + data.name + ')' : (data.username || data.name);
  document.getElementById("user-name").textContent = sidebarLabel;

  delete userProfileCache[currentUser.id];
  delete userNameCache[currentUser.id];

  statusEl.style.color = "#23a559";
  statusEl.textContent = "Saved";
  setTimeout(function() { statusEl.textContent = ""; }, 2000);
  loadProfile();
}

function removeAvatar() {
  _pendingAvatarRemove = true;
  var name = document.getElementById("profile-display-name").value.trim() || "?";
  var initial = name.charAt(0).toUpperCase();
  document.getElementById("profile-avatar-preview").innerHTML = '<div style="width:96px;height:96px;border-radius:50%;background:#5865f2;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:600;font-size:36px;margin:0 auto;">' + initial + '</div>';
  document.getElementById("btn-remove-avatar").style.display = "none";
  document.getElementById("profile-avatar-file").value = "";
}

async function saveAwayStatus() {
  const isAway = document.getElementById("profile-away").checked;
  const awayMessage = document.getElementById("profile-away-message").value.trim();

  const res = await fetch("/api/profile/away", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ isAway, awayMessage: isAway ? awayMessage : undefined }),
  });
  const data = await res.json();
  if (!res.ok) return modalError(data.error || "Failed to update status");

  var statusEl = document.getElementById("status-save-status");
  statusEl.style.color = "#23a559";
  statusEl.textContent = "Saved";
  setTimeout(function() { statusEl.textContent = ""; }, 2000);
}

// ── Profile Tabs ──

function switchProfileTab(tab) {
  document.querySelectorAll(".profile-section").forEach(function(el) { el.classList.remove("active"); });
  document.querySelectorAll(".profile-nav-item").forEach(function(el) { el.classList.remove("active"); });
  document.getElementById("profile-tab-" + tab).classList.add("active");
  document.querySelector('.profile-nav-item[onclick*="' + tab + '"]').classList.add("active");
  var errEl = document.getElementById("modal-error");
  errEl.classList.remove("visible");
  errEl.textContent = "";
  clearAvatarError();
}

// ── Account Settings ──

async function loadAccountSettings() {
  var res = await fetch("/api/auth/linked-accounts", { credentials: "include" });
  if (!res.ok) return;
  var data = await res.json();
  var providers = data.providers || [];

  // Show linked providers
  var linkedEl = document.getElementById("account-linked-providers");
  var providerLabels = { credential: "Email/Password", google: "Google", github: "GitHub", "course-oidc": "Course OIDC" };
  linkedEl.innerHTML = providers.map(function(p) {
    return '<span class="provider-badge"><span class="dot"></span>' + (providerLabels[p] || p) + '</span>';
  }).join("");

  // Show password label based on whether credential exists
  var hasPassword = providers.indexOf("credential") !== -1;
  document.getElementById("account-password-label").textContent = hasPassword ? "Change Password" : "Set Password";
  document.getElementById("account-password").placeholder = hasPassword ? "New password" : "Create a password";

  // Show link buttons for providers not yet linked
  var allProviders = [
    { id: "google", label: "Google" },
    { id: "github", label: "GitHub" },
    { id: "course-oidc", label: "Course OIDC" },
  ];
  var linkBtnsEl = document.getElementById("account-link-buttons");
  linkBtnsEl.innerHTML = allProviders
    .filter(function(p) { return providers.indexOf(p.id) === -1; })
    .map(function(p) {
      return '<button class="link-provider-btn" onclick="linkOAuthProvider(\'' + p.id + '\')">+ ' + p.label + '</button>';
    }).join("") || '<span style="color:#949ba4; font-size:13px;">All providers linked</span>';
}

async function linkOAuthProvider(provider) {
  var res = await fetch("/api/auth/link-social", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ provider: provider, callbackURL: window.location.origin + "/" }),
  });
  var data = await res.json();
  if (data.url) {
    window.location.href = data.url;
  }
}

async function saveAccountPassword() {
  var pw = document.getElementById("account-password").value;
  var statusEl = document.getElementById("account-password-status");
  if (!pw || pw.length < 6) {
    statusEl.style.color = "#d83c3e";
    statusEl.textContent = "Password must be at least 6 characters";
    return;
  }

  var res = await fetch("/api/auth/set-password", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ newPassword: pw }),
  });
  var data = await res.json();

  if (!res.ok) {
    statusEl.style.color = "#d83c3e";
    statusEl.textContent = data.error || "Failed to save password";
    return;
  }

  statusEl.style.color = "#23a559";
  statusEl.textContent = "Password saved";
  document.getElementById("account-password").value = "";
  loadAccountSettings();
}

// ── User cache ──

async function getUserName(userId) {
  if (userNameCache[userId]) return userNameCache[userId];
  const profile = await getUserProfile(userId);
  userNameCache[userId] = profile.name || userId.slice(0, 8);
  return userNameCache[userId];
}

async function getUserProfile(userId) {
  if (userProfileCache[userId]) return userProfileCache[userId];
  try {
    const res = await fetch("/api/users/" + userId + "/profile", { credentials: "include" });
    if (res.ok) {
      const data = await res.json();
      userProfileCache[userId] = data;
      return data;
    }
  } catch {}
  return { name: userId.slice(0, 8), presence: "offline" };
}

// ── Logout ──

document.getElementById("logout-btn").addEventListener("click", async (e) => {
  e.preventDefault();
  await fetch("/api/auth/sign-out", {
    method: "POST",
    credentials: "include",
  });
  window.location.href = "/login.html";
});

// ── Search ──

function toggleFilters() {
  const filters = document.getElementById("search-filters");
  filters.style.display = filters.style.display === "none" ? "block" : "none";
}

function clearSearch() {
  document.getElementById("search-query").value = "";
  document.getElementById("search-results").style.display = "none";
  document.getElementById("search-results").innerHTML = "";
  document.getElementById("search-filters").style.display = "none";
  document.getElementById("search-clear").style.display = "none";
  document.getElementById("search-author").value = "";
  document.getElementById("search-after").value = "";
  document.getElementById("search-before").value = "";
  // Restore member list
  document.getElementById("member-list").style.display = "block";
  document.getElementById("member-sidebar-header").textContent = "Members";
  // Re-show member sidebar only if viewing a channel or group DM
  if (currentChannel) {
    loadChannelMembers(currentChannel.id);
  } else if (currentConversation && currentConversation.isGroup) {
    loadConversationMembers(currentConversation.id);
  } else {
    document.getElementById("member-sidebar").style.display = "none";
  }
}

async function runSearch() {
  const q = document.getElementById("search-query").value.trim();
  const authorName = document.getElementById("search-author").value.trim();
  const after = document.getElementById("search-after").value;
  const before = document.getElementById("search-before").value;

  if (!currentTarget && !currentCommunityId) return;

  let url;
  if (currentTarget && currentTarget.type === "conversation") {
    url = "/api/search?conversationId=" + encodeURIComponent(currentTarget.id) + "&q=" + encodeURIComponent(q);
  } else if (currentCommunityId) {
    url = "/api/search?communityId=" + encodeURIComponent(currentCommunityId) + "&q=" + encodeURIComponent(q);
  } else {
    return;
  }

  if (authorName) {
    const users = await (await fetch("/api/users/search?q=" + encodeURIComponent(authorName), { credentials: "include" })).json();
    if (users.length > 0) url += "&authorId=" + users[0].id;
  }

  if (after) url += "&after=" + new Date(after).toISOString();
  if (before) url += "&before=" + new Date(before + "T23:59:59").toISOString();

  const res = await fetch(url, { credentials: "include" });
  const results = await res.json();
  const container = document.getElementById("search-results");
  container.style.display = "block";
  document.getElementById("member-list").style.display = "none";
  document.getElementById("member-sidebar-header").textContent = "Search Results";
  document.getElementById("member-sidebar").style.display = "flex";
  document.getElementById("search-clear").style.display = "inline";

  if (!res.ok) {
    container.innerHTML = '<div class="search-no-results">' + escapeHtml(results.error || "Search failed") + '</div>';
    return;
  }

  if (results.length === 0) {
    container.innerHTML = '<div class="search-no-results">No results found.</div>';
    return;
  }

  container.innerHTML = "";
  for (const msg of results) {
    const name = await getUserName(msg.authorId);
    const time = new Date(msg.createdAt).toLocaleString();
    const item = document.createElement("div");
    item.className = "search-result-item";
    item.innerHTML =
      '<div class="search-result-meta">' + escapeHtml(name) + ' &middot; ' + time + '</div>' +
      '<div class="search-result-content">' + escapeHtml(msg.content) + '</div>';

    item.onclick = async () => {
      container.style.display = "none";
      if (msg.channelId) {
        const chEl = document.querySelector('[data-channel-id="' + msg.channelId + '"]');
        const chText = chEl ? chEl.textContent.trim() : "";
        const chName = chText.replace(/^#\s*/, "").replace(/\s*🔒$/, "");
        const chIsPrivate = chText.endsWith("🔒");
        await openChannel(msg.channelId, chName, currentCommunityId, chIsPrivate, msg.id);
      } else if (msg.conversationId) {
        await openConversation(msg.conversationId, msg.id);
      }
    };

    container.appendChild(item);
  }
}

document.getElementById("search-query").addEventListener("keydown", (e) => {
  if (e.key === "Enter") runSearch();
});

document.getElementById("dm-username-search").addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  const first = document.querySelector("#dm-search-results .sidebar-item");
  if (first) first.click();
});

document.getElementById("community-name").addEventListener("keydown", (e) => {
  if (e.key === "Enter") createCommunity();
});

document.getElementById("community-id").addEventListener("keydown", (e) => {
  if (e.key === "Enter") joinCommunity();
});

document.getElementById("channel-name").addEventListener("keydown", (e) => {
  if (e.key === "Enter") createChannel();
});

// ── Attachments ──

let pendingFiles = [];
var MAX_ATTACHMENT_SIZE = 2 * 1024 * 1024;

function updateAttachments() {
  const fileInput = document.getElementById("file-input");
  const newFiles = Array.from(fileInput.files || []);
  var rejected = [];
  for (const f of newFiles) {
    if (pendingFiles.length >= 4) {
      alert("Maximum 4 attachments allowed");
      break;
    }
    if (f.size > MAX_ATTACHMENT_SIZE) {
      rejected.push(f.name);
      continue;
    }
    pendingFiles.push(f);
  }
  if (rejected.length > 0) {
    alert(rejected.join(", ") + (rejected.length === 1 ? " is" : " are") + " too large (max " + Math.round(MAX_ATTACHMENT_SIZE / 1024 / 1024) + " MB)");
  }
  fileInput.value = "";
  renderAttachmentPreview();
  document.getElementById("message-input").focus();
}

function removeAttachment(index) {
  pendingFiles.splice(index, 1);
  renderAttachmentPreview();
}

function renderAttachmentPreview() {
  const preview = document.getElementById("attachment-preview");
  preview.innerHTML = "";
  pendingFiles.forEach((f, i) => {
    const item = document.createElement("div");
    item.className = "att-item";
    const img = document.createElement("img");
    img.src = URL.createObjectURL(f);
    const btn = document.createElement("button");
    btn.className = "att-remove";
    btn.innerHTML = "&times;";
    btn.onclick = () => removeAttachment(i);
    item.appendChild(img);
    item.appendChild(btn);
    preview.appendChild(item);
  });
}

// ── Send message ──

document.getElementById("message-input").addEventListener("keydown", async (e) => {
  if (e.key !== "Enter" || !currentTarget) return;
  const input = e.target;
  const content = input.value.trim();
  if (!content && pendingFiles.length === 0) return;
  if (content.length > 8000) {
    showToast("Message too long (max 8000 characters).", "error");
    return;
  }

  input.value = "";

  const url = currentTarget.type === "channel"
    ? "/api/channels/" + currentTarget.id + "/messages"
    : "/api/conversations/" + currentTarget.id + "/messages";

  if (pendingFiles.length > 0) {
    const formData = new FormData();
    if (content) formData.append("content", content);
    for (const f of pendingFiles) formData.append("attachments", f);
    pendingFiles = [];
    renderAttachmentPreview();
    await fetch(url, { method: "POST", credentials: "include", body: formData });
  } else {
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ content }),
    });
  }
});

// ── Utilities ──

function showToast(message, type) {
  const toast = document.createElement("div");
  toast.className = "toast toast-" + (type || "info");
  toast.textContent = message;
  document.body.appendChild(toast);
  setTimeout(() => toast.classList.add("toast-visible"), 10);
  setTimeout(() => {
    toast.classList.remove("toast-visible");
    setTimeout(() => toast.remove(), 300);
  }, 3000);
}

var _scrollObserver = null;

function scrollToBottom() {
  var list = document.getElementById("message-list");
  list.scrollTop = list.scrollHeight;

  // Clean up previous observer
  if (_scrollObserver) { _scrollObserver.disconnect(); _scrollObserver = null; }

  // Watch for any size changes in the message list (image loads, lazy content)
  // and keep scrolling to bottom until no changes for 1 second
  var lastHeight = list.scrollHeight;
  var stableCount = 0;

  _scrollObserver = new ResizeObserver(function() {
    if (list.scrollHeight !== lastHeight) {
      lastHeight = list.scrollHeight;
      list.scrollTop = list.scrollHeight;
      stableCount = 0;
    } else {
      stableCount++;
      if (stableCount > 5) {
        _scrollObserver.disconnect();
        _scrollObserver = null;
      }
    }
  });

  // Observe all children for size changes
  Array.from(list.children).forEach(function(child) {
    _scrollObserver.observe(child);
  });
  _scrollObserver.observe(list);
}

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}

// ── Init ──

checkAuth();
