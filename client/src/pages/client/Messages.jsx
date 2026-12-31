import { useState, useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import MessageThread from './MessageThread';
import MarkAllRead from '../../components/MarkAllRead';

// On the client side, the "team inbox" (conversations.client_id set, client
// is the client themselves) is re-labelled so it doesn't look like the
// client is chatting with themselves.
const TEAM_INBOX_LABEL = 'Ageless Movement Team';
const TEAM_INBOX_ICON  = '🏋️';
// Feedback & Testimonials renders in its own section, not among community groups.
const FEEDBACK_TITLE = 'Feedback & Testimonials';
// Fixed display order for the community groups.
const GROUP_ORDER = ['Active Clients', 'Weekly Wins', 'Q&A for the Community'];
// Per-section tints so the three kinds of conversation read as distinct.
const TINT_DIRECT   = { background: 'rgba(255,156,51,0.07)', border: '1px solid rgba(255,156,51,0.28)' };
const TINT_FEEDBACK = { background: 'rgba(133,255,186,0.06)' };
const isTeamInboxForClient = (conv, viewerId) =>
  conv.client_id && viewerId && conv.client_id === viewerId;

export default function Messages() {
  const { token, user } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [conversations, setConversations] = useState([]);
  const params = new URLSearchParams(location.search);
  const conversationId = Number(params.get('thread'));
  const selectedConvo = conversations.find(convo => convo.id === conversationId);
  const openThread = convo => navigate(`/messages?thread=${convo.id}`);

  useEffect(() => { fetchConversations(); }, []);

  // Auto-open the team inbox when arriving from the post-onboarding
  // "Subscribe to Prime" CTA. The server has already stamped
  // tier_requested_id + logged the intent so the coach sees the request
  // in their priority inbox; this just gives the client somewhere to
  // chat about payment details until Stripe is wired.
  useEffect(() => {
    if (!conversations.length || !user?.id) return;
    const params = new URLSearchParams(location.search);
    const intent = params.get('intent');
    if (intent !== 'upgrade-prime') return;
    const teamInbox = conversations.find(c => isTeamInboxForClient(c, user.id))
      || conversations.find(c => c.type === 'direct');
    if (teamInbox) {
      navigate(`/messages?thread=${teamInbox.id}`, { replace: true });
    }
  }, [conversations, user, location.search, navigate]);

  const fetchConversations = async () => {
    try {
      const res = await fetch('/api/messages/conversations', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const data = await res.json();
        setConversations(data.conversations);
      }
    } catch (err) { console.error(err); }
  };

  if (selectedConvo) {
    const title = isTeamInboxForClient(selectedConvo, user?.id)
      ? TEAM_INBOX_LABEL
      : selectedConvo.type === 'direct'
        ? selectedConvo.other_user?.name || 'Chat'
        : selectedConvo.title;
    return <MessageThread conversationId={selectedConvo.id} title={title} onBack={() => { if (window.history.state?.idx > 0) navigate(-1); else navigate('/messages', { replace: true }); fetchConversations(); }} />;
  }

  // The "Ageless Movement Team" inbox is stored as a group (client_id set) but
  // should read as the client's direct line to the team, so it sits at the top
  // of Direct Messages rather than buried among community groups.
  const teamInbox = conversations.find(c => isTeamInboxForClient(c, user?.id));
  const direct = [
    teamInbox,
    ...conversations.filter(c => c.type === 'direct' && !isTeamInboxForClient(c, user?.id)),
  ].filter(Boolean);
  const feedback = conversations.find(
    c => c.type === 'group' && !c.client_id && c.title === FEEDBACK_TITLE,
  );
  const groups = conversations
    .filter(c => c.type === 'group' && !isTeamInboxForClient(c, user?.id) && c.title !== FEEDBACK_TITLE)
    .sort((a, b) => {
      const rank = (t) => { const i = GROUP_ORDER.indexOf(t); return i === -1 ? GROUP_ORDER.length : i; };
      return rank(a.title) - rank(b.title);
    });

  const formatDate = (dateStr) => {
    if (!dateStr) return '';
    const d = new Date(dateStr);
    const today = new Date();
    if (d.toDateString() === today.toDateString()) return d.toLocaleTimeString('en-IE', { hour: '2-digit', minute: '2-digit' });
    const diff = Math.floor((today - d) / 86400000);
    if (diff === 1) return 'Yesterday';
    return d.toLocaleDateString('en-IE', { day: 'numeric', month: 'short' });
  };

  return (
    <div className="page-content">
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
        <div style={{
          width: 44, height: 44, borderRadius: '50%', background: 'var(--bg-card)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}>
          <span style={{ fontSize: 20 }}>👤</span>
        </div>
        <h1 style={{ fontSize: 20, fontWeight: 700, flex: 1 }}>Direct Messages</h1>
        <MarkAllRead token={token} onDone={fetchConversations} />
      </div>

      {/* Direct Messages */}
      {direct.length > 0 && (
        <>
          <p style={{ fontSize: 12, color: 'var(--text-secondary)', fontWeight: 600, marginBottom: 8, letterSpacing: 1 }}>DIRECT MESSAGES</p>
          {direct.map((conv) => {
            const isTeam = isTeamInboxForClient(conv, user?.id);
            return (
              <div key={conv.id} onClick={() => openThread(conv)} className="card-sm" style={{
                display: 'flex', alignItems: 'center', gap: 12, cursor: 'pointer',
                ...(isTeam ? TINT_DIRECT : {}),
              }}>
                {isTeam ? (
                  <div style={{
                    width: 48, height: 48, borderRadius: '50%', background: 'rgba(255,140,0,0.12)', flexShrink: 0,
                    display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 20,
                  }}>
                    {TEAM_INBOX_ICON}
                  </div>
                ) : conv.other_user?.photo_url ? (
                  <img
                    src={conv.other_user.photo_url}
                    alt=""
                    style={{ width: 48, height: 48, borderRadius: '50%', objectFit: 'cover', flexShrink: 0 }}
                  />
                ) : (
                  <div style={{
                    width: 48, height: 48, borderRadius: '50%', background: 'var(--accent)', flexShrink: 0,
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    fontSize: 18, fontWeight: 700, color: '#fff',
                  }}>
                    {conv.other_user?.name?.charAt(0) || '?'}
                  </div>
                )}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <p style={{ fontWeight: 600, fontSize: 15 }}>{isTeam ? TEAM_INBOX_LABEL : (conv.other_user?.name || 'Coach')}</p>
                    <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{formatDate(conv.last_message_at)}</p>
                  </div>
                  <p style={{ fontSize: 13, color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {conv.last_message || 'No messages yet'}
                  </p>
                </div>
              </div>
            );
          })}
        </>
      )}

      {/* Groups */}
      {groups.length > 0 && (
        <>
          <p style={{ fontSize: 12, color: 'var(--text-secondary)', fontWeight: 600, margin: '20px 0 8px', letterSpacing: 1 }}>GROUPS</p>
          {groups.map((conv) => {
            const displayTitle = conv.title;
            const displayIcon  = conv.icon || '💬';
            const iconBg       = conv.icon_bg || 'var(--bg-card)';
            const brandedImage = conv.image_url;
            return (
              <div key={conv.id} onClick={() => openThread(conv)} className="card-sm" style={{
                display: 'flex', alignItems: 'center', gap: 12, cursor: 'pointer',
              }}>
                {brandedImage ? (
                  <div style={{
                    width: 48, height: 48, borderRadius: '50%', overflow: 'hidden', flexShrink: 0,
                  }}>
                    <img src={brandedImage} alt={displayTitle}
                      style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                  </div>
                ) : (
                  <div style={{
                    width: 48, height: 48, borderRadius: '50%',
                    background: iconBg,
                    display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 20, flexShrink: 0,
                  }}>
                    {displayIcon}
                  </div>
                )}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <p style={{ fontWeight: 600, fontSize: 15 }}>{displayTitle}</p>
                    <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{formatDate(conv.last_message_at)}</p>
                  </div>
                  <p style={{ fontSize: 13, color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {conv.last_message || 'No messages yet'}
                  </p>
                </div>
              </div>
            );
          })}
        </>
      )}

      {/* Feedback & Testimonials - its own section, tinted to read apart from groups */}
      {feedback && (
        <>
          <p style={{ fontSize: 12, color: 'var(--text-secondary)', fontWeight: 600, margin: '20px 0 8px', letterSpacing: 1 }}>FEEDBACK &amp; TESTIMONIALS</p>
          <div onClick={() => navigate('/feedback')} className="card-sm" style={{
            display: 'flex', alignItems: 'center', gap: 12, cursor: 'pointer',
            ...TINT_FEEDBACK,
          }}>
            <div style={{
              width: 48, height: 48, borderRadius: '50%', background: feedback.icon_bg || 'rgba(133,255,186,0.18)',
              display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 20, flexShrink: 0,
            }}>
              {feedback.icon || '⭐'}
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <p style={{ fontWeight: 600, fontSize: 15 }}>{feedback.title}</p>
                <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{formatDate(feedback.last_message_at)}</p>
              </div>
              <p style={{ fontSize: 13, color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {feedback.last_message || 'Share feedback or a testimonial'}
              </p>
            </div>
          </div>
        </>
      )}

      {conversations.length === 0 && (
        <div className="placeholder-page">
          <p style={{ color: 'var(--text-secondary)' }}>No conversations yet</p>
        </div>
      )}
    </div>
  );
}
