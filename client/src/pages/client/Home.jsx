import { useState, useEffect, useMemo } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { modal } from '../../components/Modal';
import { useFavourites } from '../../context/FavouritesContext';
import { CalendarIcon } from '../../components/Icons';
import WorkoutThumb, { MiniThumb } from '../../components/WorkoutThumb';
import EnhancedToday, { invalidateTodayCache } from '../../components/EnhancedToday';
import NotificationPopup from '../../components/NotificationPopup';
import { cachedGet } from '../../lib/apiCache';
import { getWeekDates, localIso, weekLabel } from '../../lib/weekDates';
import {
  ACTIVITY_LEVELS,
  EATING_STYLES,
  SEX_OPTIONS,
  cmToFtIn,
  ftInToCm,
  kgToLbs,
  lbsToKg,
  calculateTargets,
} from '../../lib/nutritionTargets';

const DAYS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];

// Module-level cache so tab switches don't flash blank while data refetches.
const homeCache = { dashboard: null, weekSchedule: null, athleteFeatures: null, hasEnhancedToday: false };
// Reset the home view cache on logout so a subsequent login doesn't briefly
// render the previous user's dashboard (e.g. a stale workout thumbnail).
if (typeof window !== 'undefined') {
  window.addEventListener('am-logout', () => {
    homeCache.dashboard = null;
    homeCache.weekSchedule = null;
    homeCache.athleteFeatures = null;
    homeCache.hasEnhancedToday = false;
  });
}

export default function Home() {
  const { user, token, logout, profile: authProfile, refreshProfile } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const { favourites } = useFavourites() || { favourites: [] };
  const [todayIso, setTodayIso] = useState(() => localIso(new Date()));
  const timezoneQuery = new URLSearchParams({ tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' });
  const [dashboard, setDashboard] = useState(homeCache.dashboard);
  // Onboarding checklist status - controls whether Today's Tasks hides.
  // Today's Tasks only appears once the 5 first-action tasks are done.
  const [onboardingDone, setOnboardingDone] = useState(false);
  const [tasks, setTasks] = useState([]);
  const [tasksExpanded, setTasksExpanded] = useState(false);
  const [addingTask, setAddingTask] = useState(false);
  const [newTaskLabel, setNewTaskLabel] = useState('');
  const [weekSchedule, setWeekSchedule] = useState(homeCache.weekSchedule || {}); // { 'YYYY-MM-DD': { count, completed_count, logged_count, is_rest_day } }
  const [selectedDay, setSelectedDay] = useState(null); // 'YYYY-MM-DD' or null
  const [dayWorkouts, setDayWorkouts] = useState([]); // workouts for the selected day
  const [dayLoggedWorkouts, setDayLoggedWorkouts] = useState([]); // logged workouts for the selected day
  const [dayIsRestDay, setDayIsRestDay] = useState(false);
  const [showAddPicker, setShowAddPicker] = useState(false); // show explore workout picker
  const [addPickerTab, setAddPickerTab] = useState('favourites'); // 'favourites' | 'recent' | 'browse'
  const [exploreWorkouts, setExploreWorkouts] = useState([]); // individual workouts from explore sections
  const [recentWorkouts, setRecentWorkouts] = useState([]); // recently logged workouts
  const [exploreLoading, setExploreLoading] = useState(false);
  const [movingWorkout, setMovingWorkout] = useState(null); // { workout_id, program_id, original_date, title }
  const [moveTarget, setMoveTarget] = useState(null); // 'YYYY-MM-DD'
  const [movePermanent, setMovePermanent] = useState(false);
  const [moveSaving, setMoveSaving] = useState(false);
  const [athleteFeatures, setAthleteFeatures] = useState(homeCache.athleteFeatures);
  const [hasEnhancedToday, setHasEnhancedToday] = useState(homeCache.hasEnhancedToday);
  const [notifications, setNotifications] = useState([]);
  const [showStepInput, setShowStepInput] = useState(false);
  const [stepInput, setStepInput] = useState('');
  // Reminder preferences. Default-ON so existing surfaces keep rendering
  // until the user explicitly toggles something off in Profile -> Reminders.
  // Read on mount; refetch when window regains focus so toggle changes
  // made in another tab apply without a full reload.
  const [prefs, setPrefs] = useState({
    workout_reminder: true, meal_logging: true, water_intake: true,
    daily_checkin: true, weekly_checkin: true, supplement_reminder: true,
  });
  const today = new Date();
  // 0 is this week, 1 next week, -1 last week.
  const [weekOffset, setWeekOffset] = useState(0);
  const weekDates = getWeekDates(weekOffset);
  const todayStr = today.toLocaleDateString('en-IE', { weekday: 'short', day: 'numeric', month: 'short' });

  useEffect(() => {
    fetchAthleteFeatures();
    fetchNotifications();
    fetchOnboardingStatus();
    fetchPrefs();
  }, []);

  useEffect(() => {
    fetchDashboard();
    const refreshDay = () => {
      const date = localIso(new Date());
      if (date !== todayIso) setTodayIso(date);
      else if (!document.hidden) fetchDashboard();
    };
    const now = new Date();
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const timer = setTimeout(refreshDay, midnight - now);
    window.addEventListener('focus', refreshDay);
    window.addEventListener('athlete-today-invalidate', fetchDashboard);
    document.addEventListener('visibilitychange', refreshDay);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', refreshDay);
      window.removeEventListener('athlete-today-invalidate', fetchDashboard);
      document.removeEventListener('visibilitychange', refreshDay);
    };
  }, [todayIso, token]);

  // Pull the user's reminder toggles. Missing keys mean "default ON" so
  // existing rows in client_profiles.reminder_preferences with only a
  // subset of keys still behave sensibly.
  const fetchPrefs = async () => {
    const d = await cachedGet('/api/athlete/preferences', {
      headers: { Authorization: `Bearer ${token}` }, ttl: 120_000,
    });
    if (d?.preferences && typeof d.preferences === 'object') {
      setPrefs((prev) => ({ ...prev, ...d.preferences }));
    }
  };

  // BMR recovery - silent self-heal for users whose questionnaire never
  // landed server-side (e.g. closed the app between the last question
  // and the SuggestionScreen / Packages step pre-2026-04-29). If profile
  // is loaded with no biology fields AND we still have their answers in
  // localStorage, re-fire finalize once so their targets compute and
  // persist. Idempotent: profile.calorie_target jumping off 2200 default
  // is the visible signal that recovery worked.
  useEffect(() => {
    if (!authProfile || !token) return;
    const missingBio = !authProfile.sex && !authProfile.height_cm && !authProfile.weight_kg;
    if (!missingBio) return;
    let stored;
    try { stored = JSON.parse(localStorage.getItem('am_onboarding_answers') || 'null'); } catch {}
    if (!stored || typeof stored !== 'object') return;
    const hasBmrInputs =
      typeof stored.age === 'number'
      && typeof stored.sex === 'string'
      && typeof stored.height_cm === 'number'
      && typeof stored.weight_kg === 'number';
    if (!hasBmrInputs) return;
    fetch('/api/onboarding/finalize', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ answers: stored }),
    }).then((r) => {
      if (!r.ok) return;
      try { localStorage.removeItem('am_onboarding_answers'); } catch {}
      refreshProfile?.();
    }).catch(() => { /* silent - user can still use the prompt card */ });
  }, [authProfile?.user_id, token]);

  // Lightweight poll of the onboarding checklist so Today's Tasks
  // appears the moment the client finishes their 5 first-actions.
  const fetchOnboardingStatus = async () => {
    try {
      const r = await fetch('/api/onboarding/checklist', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!r.ok) return;
      const j = await r.json();
      // Dismissing the card also unlocks Today's Tasks - if the client opted
      // out of the checklist, don't keep their daily task slot hidden.
      setOnboardingDone(!!j.all_done || !!j.dismissed);
    } catch (e) { /* swallow */ }
  };

  const fetchNotifications = async () => {
    try {
      const res = await fetch('/api/notifications/active', { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) return;
      const d = await res.json();
      setNotifications(d.notifications || []);
    } catch (err) { console.error(err); }
  };

  const dismissNotification = async (n) => {
    setNotifications(prev => prev.filter(x => x.id !== n.id));
    try {
      await fetch(`/api/notifications/${n.id}/dismiss`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ occurrence_date: n.occurrence_date }),
      });
    } catch (err) { console.error(err); }
  };

  const completeCheckin = async (n, payload) => {
    setNotifications(prev => prev.filter(x => x.id !== n.id));
    try {
      // Pass back the same occurrence_date /active gave us so the server
      // marks the right day's completion (otherwise UTC-vs-local mismatch
      // makes the popup reappear shortly after submit).
      await fetch(`/api/notifications/${n.id}/complete-checkin`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, occurrence_date: n.occurrence_date }),
      });
    } catch (err) { console.error(err); }
  };

  // If the URL has ?day=YYYY-MM-DD (e.g. user navigated back from a workout
  // preview), reopen the day-detail sheet for that date.
  // If ?add=1 is also present, open the add-workout picker directly.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const day = params.get('day');
    const shouldAdd = params.get('add') === '1';
    if (day && day !== selectedDay) {
      openDay(day).then?.(() => {
        if (shouldAdd) openAddPicker();
      });
      // openDay isn't async, so schedule shouldAdd check after state settles
      if (shouldAdd) setTimeout(() => openAddPicker(), 50);
    }
  }, [location.search]);

  const fetchAthleteFeatures = async () => {
    // Feature flags barely change — long TTL, and de-duped across mounts.
    const data = await cachedGet('/api/athlete/features', {
      headers: { Authorization: `Bearer ${token}` }, ttl: 300_000,
    });
    if (data) {
      homeCache.athleteFeatures = data.features || null;
      setAthleteFeatures(data.features || null);
    }
  };

  useEffect(() => { fetchWeekSchedule(); }, [weekOffset, todayIso]);

  const fetchWeekSchedule = async () => {
    try {
      const start = localIso(weekDates[0]);
      const res = await fetch(`/api/schedule/week?start=${start}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const data = await res.json();
        if (weekOffset === 0) homeCache.weekSchedule = data.week || {};
        setWeekSchedule(data.week || {});
      }
    } catch (err) {
      console.error('Week schedule fetch error:', err);
    }
  };

  const openDay = async (date) => {
    setSelectedDay(date);
    setDayWorkouts([]);
    setDayLoggedWorkouts([]);
    setDayIsRestDay(false);
    setShowAddPicker(false);
    try {
      const res = await fetch(`/api/schedule?date=${date}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const data = await res.json();
        setDayWorkouts(data.workouts || []);
        setDayLoggedWorkouts(data.logged_workouts || []);
        setDayIsRestDay(!!data.is_rest_day);
      }
    } catch (err) {
      console.error('Day schedule fetch error:', err);
    }
  };

  const removeFromSchedule = async (scheduleId) => {
    setDayWorkouts(prev => prev.filter(w => w.schedule_id !== scheduleId));
    try {
      await fetch(`/api/schedule/${scheduleId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      fetchWeekSchedule();
      if (selectedDay === todayIso) invalidateTodayCache();
    } catch (err) {
      console.error('Remove schedule error:', err);
    }
  };

  const toggleRestDay = async (date) => {
    const newVal = !dayIsRestDay;
    setDayIsRestDay(newVal);
    try {
      if (newVal) {
        await fetch('/api/schedule/rest-day', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ date }),
        });
      } else {
        await fetch(`/api/schedule/rest-day?date=${date}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        });
      }
      fetchWeekSchedule();
    } catch (err) {
      console.error('Rest day toggle error:', err);
      setDayIsRestDay(!newVal);
    }
  };

  const openAddPicker = async () => {
    setShowAddPicker(true);
    setAddPickerTab('favourites');
    if (exploreWorkouts.length > 0) return; // already loaded
    setExploreLoading(true);
    try {
      // Explore content is cached (shared with the Explore page); recent
      // workouts stay live since they change as the user logs sessions.
      const [exploreData, recentRes] = await Promise.all([
        cachedGet('/api/explore/content', { headers: { Authorization: `Bearer ${token}` }, ttl: 60_000 }),
        fetch('/api/schedule/recent-workouts', { headers: { Authorization: `Bearer ${token}` } }),
      ]);
      if (exploreData) {
        const data = exploreData;
        // Endpoint returns { sections: [...] }, though older versions returned an array.
        const sections = Array.isArray(data) ? data : (data.sections || []);
        const workouts = [];
        for (const section of sections) {
          if (section.locked) continue;
          for (const item of (section.items || [])) {
            if (item.item_type === 'workout' && item.title) {
              workouts.push({
                id: item.item_id,
                title: item.title,
                image_url: item.image_url,
                duration: item.duration,
                body_parts: item.body_parts,
                workout_type: item.workout_type,
                section_title: section.title,
              });
            }
          }
        }
        setExploreWorkouts(workouts);
      }
      if (recentRes.ok) {
        const data = await recentRes.json();
        setRecentWorkouts(data.workouts || []);
      }
    } catch (err) {
      console.error('Add picker fetch error:', err);
    }
    setExploreLoading(false);
  };

  const addWorkoutToDay = async (workoutId) => {
    if (!selectedDay) return;
    try {
      const res = await fetch('/api/schedule', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ workout_id: workoutId, scheduled_date: selectedDay }),
      });
      if (res.status === 409) {
        const data = await res.json().catch(() => ({}));
        modal.notify(data.error || 'This workout is already scheduled for that day.');
        return;
      }
      setShowAddPicker(false);
      openDay(selectedDay);
      fetchWeekSchedule();
      if (selectedDay === todayIso) invalidateTodayCache();
    } catch (err) {
      console.error('Add workout error:', err);
    }
  };

  const startMoveWorkout = (workout) => {
    setMovingWorkout({
      workout_id: workout.workout_id,
      program_id: workout.program_id,
      original_date: selectedDay,
      title: workout.title,
    });
    setMoveTarget(null);
    setMovePermanent(false);
    setSelectedDay(null); // close the day detail sheet
  };

  const confirmMove = async () => {
    if (!movingWorkout || !moveTarget) return;
    setMoveSaving(true);
    try {
      await fetch('/api/schedule/reschedule', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workout_id: movingWorkout.workout_id,
          program_id: movingWorkout.program_id,
          original_date: movingWorkout.original_date,
          new_date: moveTarget,
          permanent: movePermanent,
        }),
      });
      setMovingWorkout(null);
      setMoveTarget(null);
      fetchWeekSchedule();
      // Refresh the day detail if still open
      if (selectedDay) openDay(selectedDay);
    } catch (err) {
      console.error('Reschedule error:', err);
    }
    setMoveSaving(false);
  };

  const fetchDashboard = async () => {
    try {
      const res = await fetch(`/api/dashboard?${timezoneQuery}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const data = await res.json();
        if (data.date !== localIso(new Date())) return;
        homeCache.dashboard = data;
        setDashboard(data);
        setTasks(data.tasks || []);
      }
    } catch (err) {
      console.error('Dashboard fetch error:', err);
    }
  };

  const toggleTask = async (taskId) => {
    // Optimistic update
    setTasks(prev => prev.map(t => t.id === taskId ? { ...t, completed: !t.completed } : t));
    try {
      await fetch(`/api/dashboard/tasks/${taskId}/toggle?${timezoneQuery}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch (err) {
      // Revert on error
      setTasks(prev => prev.map(t => t.id === taskId ? { ...t, completed: !t.completed } : t));
    }
  };

  const addTask = async () => {
    const label = newTaskLabel.trim();
    if (!label) return;
    setNewTaskLabel('');
    setAddingTask(false);
    try {
      const res = await fetch('/api/dashboard/tasks', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ label }),
      });
      if (res.ok) {
        const data = await res.json();
        setTasks(prev => [...prev, { id: data.id, label, completed: false, streak: 0 }]);
      }
    } catch (err) {
      console.error('Add task error:', err);
    }
  };

  const addWater = async (amount) => {
    try {
      const res = await fetch(`/api/dashboard/water?${timezoneQuery}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount_ml: amount }),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.date === dashboard?.date) {
          setDashboard(prev => prev?.date === data.date ? { ...prev, water: data.total } : prev);
          if (homeCache.dashboard?.date === data.date) homeCache.dashboard.water = data.total;
        } else {
          setTodayIso(localIso(new Date()));
          fetchDashboard();
        }
      }
    } catch (err) {
      console.error(err);
    }
  };

  // Manual step entry (temporary until native step tracking on the app build).
  const saveSteps = async () => {
    const n = parseInt(stepInput, 10);
    if (!Number.isFinite(n) || n < 0) { setStepInput(''); setShowStepInput(false); return; }
    try {
      const res = await fetch(`/api/dashboard/steps?${timezoneQuery}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ steps: n }),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.date === dashboard?.date) {
          setDashboard(prev => prev?.date === data.date ? { ...prev, steps: data.total } : prev);
          if (homeCache.dashboard?.date === data.date) homeCache.dashboard.steps = data.total;
        } else {
          setTodayIso(localIso(new Date()));
          fetchDashboard();
        }
      }
    } catch (err) {
      console.error(err);
    }
    setStepInput('');
    setShowStepInput(false);
  };

  const currentDashboard = dashboard?.date === todayIso ? dashboard : null;
  const completedTasks = tasks.filter(t => t.completed).length;
  const profile = dashboard?.profile || {};
  const streak = dashboard?.streak || { current_streak: 0, best_streak: 0 };
  const nutrition = currentDashboard?.nutrition || { calories: 0, protein: 0, fat: 0, carbs: 0 };
  const waterAmount = currentDashboard?.water || 0;
  const stepsAmount = currentDashboard?.steps || 0;
  const activeProgram = dashboard?.activeProgram;
  const todayWorkout = currentDashboard?.todayWorkout;
  const programStart = activeProgram?.started_at?.slice(0, 10);
  const futureStart = programStart && programStart > todayIso
    ? new Date(programStart + 'T12:00:00').toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'short' })
    : null;
  const todayMealPlan = currentDashboard?.todayMealPlan;
  const weekActivity = currentDashboard?.weekActivity || Array(7).fill(false);

  const completionPct = activeProgram && activeProgram.total_workouts > 0
    ? Math.round((activeProgram.completed_workouts / activeProgram.total_workouts) * 100)
    : 0;

  return (
    <div className="page-content">
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
        <img src="/logo.png" alt="AM" style={{ width: 40, height: 40, borderRadius: '50%' }} />
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <button className="header-icon" onClick={() => navigate('/progress')}><CalendarIcon /></button>
          <button
            onClick={() => navigate('/profile')}
            style={{
              width: 40, height: 40, borderRadius: '50%', border: 'none',
              background: profile.profile_image_url ? 'transparent' : 'var(--accent)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              color: '#fff', fontWeight: 700, fontSize: 14, padding: 0, overflow: 'hidden',
            }}
          >
            {profile.profile_image_url ? (
              <img src={profile.profile_image_url} alt="" style={{ width: 40, height: 40, borderRadius: '50%', objectFit: 'cover' }} />
            ) : (
              user?.name?.charAt(0)?.toUpperCase() || 'U'
            )}
          </button>
        </div>
      </div>

      {/* Greeting with inline streak */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 2 }}>
        <h1 style={{ fontSize: 28, fontWeight: 700 }}>
          Hello <span>{(user?.name || 'there').split(' ')[0]}</span>
        </h1>
        {streak.current_streak > 0 && (
          <div style={{
            display: 'flex', alignItems: 'center', gap: 4, padding: '4px 10px',
            borderRadius: 20, background: 'rgba(255,149,0,0.15)',
          }}>
            <span style={{ fontSize: 16 }}>🔥</span>
            <span style={{ fontSize: 14, fontWeight: 800, color: 'var(--accent-orange)' }}>
              {streak.current_streak} day streak
            </span>
          </div>
        )}
      </div>
      <p style={{ color: 'var(--text-secondary)', fontSize: 14, marginBottom: 16 }}>
        Today · {todayStr}
      </p>

      {/* Week Calendar Strip - pinned at the top. Tap a day to see prescribed workouts. */}
      <div className="card" style={{ padding: '12px 8px', marginBottom: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
          <button type="button" aria-label="Previous week" onClick={() => setWeekOffset(o => o - 1)} style={weekNavBtn}>‹</button>
          <button
            type="button"
            onClick={() => setWeekOffset(0)}
            disabled={weekOffset === 0}
            style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', fontSize: 12, fontWeight: 700, cursor: weekOffset === 0 ? 'default' : 'pointer', padding: '4px 8px' }}
          >
            {weekLabel(weekDates)}{weekOffset !== 0 && <span style={{ color: 'var(--accent)' }}> · Back to this week</span>}
          </button>
          <button type="button" aria-label="Next week" onClick={() => setWeekOffset(o => o + 1)} style={weekNavBtn}>›</button>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-around' }}>
          {weekDates.map((date, i) => {
            const iso = localIso(date);
            const isToday = date.toDateString() === today.toDateString();
            const scheduleEntry = weekSchedule[iso] || { count: 0, completed_count: 0, logged_count: 0, is_rest_day: false };
            const scheduledCount = scheduleEntry.count || 0;
            const loggedCount = scheduleEntry.logged_count || 0;
            const isRestDay = scheduleEntry.is_rest_day;
            const hasActivity = (weekOffset === 0 && weekActivity[i]) || scheduledCount > 0 || loggedCount > 0;
            return (
              <div
                key={i}
                onClick={() => openDay(iso)}
                style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, cursor: 'pointer', flex: 1 }}
              >
                <span style={{ fontSize: 12, color: 'var(--text-secondary)', fontWeight: 600 }}>{DAYS[i]}</span>
                <div style={{ fontSize: 8, height: 6 }}>
                  {isRestDay ? (
                    <div style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--text-tertiary)' }} />
                  ) : hasActivity ? (
                    <div style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--accent)' }} />
                  ) : null}
                </div>
                <div style={{
                  width: 36, height: 36, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center',
                  fontSize: 14, fontWeight: 600, position: 'relative',
                  border: isToday ? '2px solid var(--accent-orange)' : '2px solid transparent',
                  color: isToday ? 'var(--text-primary)' : 'var(--text-secondary)',
                  background: hasActivity && !isToday ? 'rgba(61,255,210,0.1)' : 'transparent',
                }}>
                  {date.getDate()}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Onboarding checklist - sits in the prominent Daily Tasks slot
          for new clients. Auto-hides as soon as all 5 first-actions
          are complete so it doesn't crowd Home for established users. */}
      <OnboardingChecklistCard token={token} onStatusChange={fetchOnboardingStatus} />

      {/* Daily Tasks - hidden until the onboarding checklist is fully
          complete. Two competing checklists at the top of Home would
          split focus during the new-client first-actions phase. Once
          onboardingDone flips true, this becomes the primary card. */}
      {onboardingDone && (
      <div className="card" style={{ marginBottom: 12, padding: 0 }}>
        {/* Clickable header */}
        <div
          onClick={() => setTasksExpanded(!tasksExpanded)}
          style={{
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            padding: '14px 16px', cursor: 'pointer',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <h3 style={{ fontSize: 16, fontWeight: 700 }}>Today's Tasks</h3>
            <span style={{
              fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 10,
              background: completedTasks === tasks.length && tasks.length > 0 ? 'var(--accent-mint)' : 'rgba(255,255,255,0.1)',
              color: completedTasks === tasks.length && tasks.length > 0 ? '#000' : 'var(--text-secondary)',
            }}>
              {completedTasks}/{tasks.length}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {tasks.length > 0 && (
              <div style={{ position: 'relative', width: 28, height: 28 }}>
                <svg width="28" height="28" viewBox="0 0 28 28">
                  <circle cx="14" cy="14" r="11" fill="none" stroke="rgba(255,255,255,0.08)" strokeWidth="2.5" />
                  <circle
                    cx="14" cy="14" r="11" fill="none" stroke="var(--accent-mint)" strokeWidth="2.5"
                    strokeDasharray={`${2 * Math.PI * 11}`}
                    strokeDashoffset={`${2 * Math.PI * 11 * (1 - completedTasks / tasks.length)}`}
                    strokeLinecap="round" transform="rotate(-90 14 14)"
                    style={{ transition: 'stroke-dashoffset 0.3s ease' }}
                  />
                </svg>
              </div>
            )}
            <button
              onClick={(e) => { e.stopPropagation(); setAddingTask(true); setTasksExpanded(true); }}
              aria-label="Add task"
              style={{
                width: 28, height: 28, borderRadius: '50%', border: 'none',
                background: 'var(--accent-mint)', color: '#000', fontSize: 16, fontWeight: 700,
                display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer',
              }}
            >+</button>
            <svg
              width="16" height="16" viewBox="0 0 24 24" fill="none"
              stroke="var(--text-tertiary)" strokeWidth="2"
              style={{
                transition: 'transform 0.2s',
                transform: tasksExpanded ? 'rotate(180deg)' : 'rotate(0deg)',
              }}
            >
              <polyline points="6 9 12 15 18 9"/>
            </svg>
          </div>
        </div>

        {/* Expanded content */}
        {tasksExpanded && (
          <div style={{ padding: '0 16px 12px' }}>
            {/* Add task inline input */}
            {addingTask && (
              <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
                <input
                  autoFocus
                  value={newTaskLabel}
                  onChange={e => setNewTaskLabel(e.target.value)}
                  onKeyDown={e => e.key === 'Enter' && addTask()}
                  placeholder="Add a task..."
                  style={{
                    flex: 1, padding: '8px 12px', borderRadius: 10, border: '1px solid var(--divider)',
                    background: 'var(--bg-primary)', color: 'var(--text-primary)', fontSize: 14,
                    outline: 'none',
                  }}
                />
                <button onClick={addTask} style={{
                  padding: '8px 14px', borderRadius: 10, border: 'none',
                  background: 'var(--accent-mint)', color: '#000', fontSize: 13, fontWeight: 700, cursor: 'pointer',
                }}>Add</button>
                <button onClick={() => { setAddingTask(false); setNewTaskLabel(''); }} style={{
                  padding: '8px 10px', borderRadius: 10, border: 'none',
                  background: 'var(--divider)', color: 'var(--text-secondary)', fontSize: 13, cursor: 'pointer',
                }}>Cancel</button>
              </div>
            )}

            {tasks.length === 0 && !addingTask && (
              <p style={{ color: 'var(--text-tertiary)', fontSize: 13, textAlign: 'center', padding: 8 }}>No tasks assigned yet</p>
            )}

            {tasks.map((task, idx) => (
              <div
                key={task.id}
                onClick={() => toggleTask(task.id)}
                style={{
                  display: 'flex', alignItems: 'center', gap: 12, padding: '10px 0',
                  borderTop: idx === 0 ? '1px solid var(--divider)' : '1px solid var(--divider)',
                  cursor: 'pointer',
                }}
              >
                <div style={{
                  width: 24, height: 24, borderRadius: 7, flexShrink: 0,
                  border: task.completed ? 'none' : '2px solid var(--text-tertiary)',
                  background: task.completed ? 'var(--accent-mint)' : 'transparent',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  transition: 'all 0.2s',
                }}>
                  {task.completed && (
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#000" strokeWidth="3"><polyline points="20 6 9 17 4 12"/></svg>
                  )}
                </div>
                <span style={{
                  flex: 1, fontSize: 14, fontWeight: 500,
                  textDecoration: task.completed ? 'line-through' : 'none',
                  color: task.completed ? 'var(--text-tertiary)' : 'var(--text-primary)',
                  transition: 'all 0.2s',
                }}>
                  {task.label}
                </span>
                {/* Coach-assigned tasks get a badge so the client sees who set them */}
                {task.coach_id && (
                  <span title="Set by your coach" style={{
                    fontSize: 9, fontWeight: 800, padding: '2px 6px', borderRadius: 5,
                    background: 'rgba(255,140,0,0.15)', color: 'var(--accent-orange)',
                    textTransform: 'uppercase', letterSpacing: 0.4, flexShrink: 0,
                  }}>COACH</span>
                )}
                {task.streak > 0 && (
                  <span style={{
                    fontSize: 11, color: 'var(--accent-orange)', fontWeight: 600,
                    display: 'flex', alignItems: 'center', gap: 3,
                  }}>
                    🔥 {task.streak}
                  </span>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
      )}

      {/* Enhanced Today -- phase banner, sessions, meals, supplements.
          mealPlan prop overrides the BMR-derived targets with the
          coach-prescribed plan when one is assigned, so the Targets
          card represents the active prescription instead of two
          competing numbers. */}
      {athleteFeatures && (
        <EnhancedToday
          features={athleteFeatures}
          date={todayIso}
          mealPlan={prefs.meal_logging !== false ? todayMealPlan : null}
          onNavigateWorkout={(workoutId) => navigate(`/explore?workout=${workoutId}`)}
          onNavigateNutrition={(tab) => navigate(`/nutrition${tab ? `?tab=${encodeURIComponent(tab)}` : ''}`)}
          onActiveBlock={(active) => { homeCache.hasEnhancedToday = active; setHasEnhancedToday(active); }}
          onEditTargets={() => navigate('/profile?section=nutrition')}
        />
      )}

      {/* Day detail bottom sheet -- opens when user taps a day on the calendar strip */}
      {selectedDay && !showAddPicker && (
        <div
          onClick={() => {
            setSelectedDay(null);
            // Drop ?day= from URL if present so refresh/history is clean
            if (location.search.includes('day=')) navigate('/home', { replace: true });
          }}
          style={{
            position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', zIndex: 200,
            display: 'flex', alignItems: 'flex-end',
          }}
        >
          <div
            onClick={e => e.stopPropagation()}
            style={{
              background: 'var(--bg-card)', borderRadius: '20px 20px 0 0',
              width: '100%', maxWidth: 480, margin: '0 auto', padding: '16px 16px 32px',
              maxHeight: '80vh', overflow: 'auto',
            }}
          >
            <div style={{ width: 40, height: 4, borderRadius: 2, background: 'var(--divider)', margin: '0 auto 16px' }} />
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
              <h3 style={{ fontSize: 18, fontWeight: 700 }}>
                {new Date(selectedDay + 'T00:00:00').toLocaleDateString('en-IE', { weekday: 'long', day: 'numeric', month: 'long' })}
              </h3>
              {dayIsRestDay && (
                <span style={{
                  fontSize: 10, fontWeight: 700, padding: '3px 10px', borderRadius: 10,
                  background: 'rgba(142,142,147,0.15)', color: 'var(--text-secondary)',
                }}>REST DAY</span>
              )}
            </div>
            {/* Limit display: always show SCHEDULED + user ADDED; cap PROGRAM suggestions at 2.
                Coach-scheduled work is locked in; we only surface a couple of program options
                so the sheet doesn't become a long unfilterable list. */}
            {(() => { return null; })()}

            <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 12 }}>
              {(() => {
                const scheduled = dayWorkouts.filter(w => w.source === 'block').length;
                const added = dayWorkouts.filter(w => w.source === 'user').length;
                const programTotal = dayWorkouts.filter(w => w.source === 'program').length;
                const programShown = Math.min(programTotal, Math.max(0, 3 - scheduled - added));
                const total = scheduled + added + programShown + dayLoggedWorkouts.length;
                const hiddenProgram = programTotal - programShown;
                let txt = `${total} workout${total === 1 ? '' : 's'}`;
                if (dayLoggedWorkouts.length > 0) txt += ` (${dayLoggedWorkouts.length} logged)`;
                if (hiddenProgram > 0) txt += ` · +${hiddenProgram} more suggestion${hiddenProgram === 1 ? '' : 's'}`;
                return txt;
              })()}
            </p>

            {/* Scheduled & program workouts - cap program at 2 */}
            {(() => {
              const scheduled = dayWorkouts.filter(w => w.source === 'block');
              const added = dayWorkouts.filter(w => w.source === 'user');
              const programAll = dayWorkouts.filter(w => w.source === 'program');
              const remaining = Math.max(0, 3 - scheduled.length - added.length);
              const programShown = programAll.slice(0, Math.min(2, remaining));
              // Preserve original order: scheduled, user, then capped program
              return [...scheduled, ...added, ...programShown];
            })().map((w, idx) => {
              const isProgram = w.source === 'program';
              const isBlock = w.source === 'block';
              const isPrescribed = isProgram || isBlock;
              const key = w.schedule_id ?? `${w.source}-${w.workout_id ?? w.session_ref}-${idx}`;
              return (
                <div
                  key={key}
                  onClick={() => {
                    if (!w.workout_id) return;
                    // Push a history entry with ?day=... so browser-back lands us here
                    // with the day sheet re-opened, not on the bare home page.
                    navigate(`/home?day=${selectedDay}`, { replace: true });
                    navigate(`/explore?workout=${w.workout_id}&from=calendar&date=${selectedDay}`);
                  }}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 12,
                    padding: isBlock ? '12px 14px' : '10px 0',
                    marginBottom: isBlock ? 8 : 0,
                    borderBottom: isBlock ? 'none' : '1px solid var(--divider)',
                    background: isBlock ? 'rgba(133,255,186,0.18)' : 'transparent',
                    border: isBlock ? '1px solid rgba(133,255,186,0.35)' : 'none',
                    borderRadius: isBlock ? 12 : 0,
                    cursor: 'pointer',
                  }}
                >
                  <div style={{ width: 56, flexShrink: 0 }}>
                    <WorkoutThumb
                      title={w.title}
                      thumbnailUrl={w.image_url}
                      aspectRatio="1/1"
                      borderRadius={10}
                      titleFontSize={9}
                    />
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 2 }}>
                      <p style={{ fontSize: 14, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
                        {w.title}
                      </p>
                      {isBlock ? (
                        <span style={{
                          fontSize: 9, fontWeight: 800, padding: '2px 6px', borderRadius: 4,
                          background: 'rgba(20,90,55,0.9)', color: '#D6FFE8',
                          textTransform: 'uppercase', letterSpacing: 0.3, flexShrink: 0,
                        }}>SCHEDULED</span>
                      ) : isProgram ? (
                        <span style={{
                          fontSize: 9, fontWeight: 700, padding: '2px 6px', borderRadius: 4,
                          background: 'rgba(255,149,0,0.15)', color: 'var(--accent-orange)',
                          textTransform: 'uppercase', letterSpacing: 0.3, flexShrink: 0,
                        }}>PROGRAM</span>
                      ) : (
                        <span style={{
                          fontSize: 9, fontWeight: 700, padding: '2px 6px', borderRadius: 4,
                          background: 'rgba(61,255,210,0.15)', color: 'var(--accent-mint)',
                          textTransform: 'uppercase', letterSpacing: 0.3, flexShrink: 0,
                        }}>ADDED</span>
                      )}
                    </div>
                    <p style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                      {w.duration_mins} mins · {w.body_parts || w.workout_type}
                      {isBlock && w.time_slot ? ` · ${w.time_slot}` : ''}
                    </p>
                    {w.program_title && isProgram && (
                      <p style={{ fontSize: 10, color: 'var(--accent)', fontWeight: 600, marginTop: 2 }}>
                        {w.program_title} · W{w.week_number} D{w.day_number}
                      </p>
                    )}
                  </div>
                  {isProgram ? (
                    <button
                      onClick={(e) => { e.stopPropagation(); startMoveWorkout(w); }}
                      title="Schedule on a different day"
                      style={{
                        background: 'rgba(255,149,0,0.12)', border: 'none', borderRadius: 8,
                        padding: '6px 10px', color: 'var(--accent-orange)', fontSize: 11,
                        fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap',
                      }}
                    >Schedule</button>
                  ) : isBlock ? null : (
                    <button
                      onClick={(e) => { e.stopPropagation(); removeFromSchedule(w.schedule_id); }}
                      style={{
                        background: 'rgba(255,59,48,0.1)', border: 'none', borderRadius: 8,
                        padding: '6px 10px', color: '#FF453A', fontSize: 11, fontWeight: 600, cursor: 'pointer',
                      }}
                    >Remove</button>
                  )}
                </div>
              );
            })}

            {/* Logged workouts (from Log Other Workout or completed workouts) */}
            {dayLoggedWorkouts.map((lw) => (
              <div
                key={`log-${lw.log_id}`}
                style={{
                  display: 'flex', alignItems: 'center', gap: 12,
                  padding: '12px 14px', marginBottom: 8,
                  background: 'rgba(180,245,200,0.35)',
                  border: '1px solid rgba(120,220,150,0.4)',
                  borderRadius: 12,
                }}
              >
                <div style={{
                  width: 56, height: 56, borderRadius: 10, flexShrink: 0,
                  overflow: 'hidden',
                }}>
                  {lw.image_url ? (
                    <img src={lw.image_url} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: 10 }} />
                  ) : (
                    <MiniThumb title={lw.title || 'Workout'} size={56} />
                  )}
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 2 }}>
                    <p style={{ fontSize: 14, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
                      {lw.workout_id === 0 || !lw.workout_id
                        ? (lw.notes?.split(':')[0] || 'Other Workout')
                        : lw.title}
                    </p>
                    <span style={{
                      fontSize: 9, fontWeight: 800, padding: '2px 6px', borderRadius: 4,
                      background: 'rgba(20,110,55,0.9)', color: '#E0FFE8',
                      textTransform: 'uppercase', letterSpacing: 0.3, flexShrink: 0,
                    }}>LOGGED</span>
                  </div>
                  <p style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                    {lw.duration_mins ? `${lw.duration_mins} mins` : 'Completed'}
                    {lw.notes && lw.workout_id === 0 && lw.notes.includes(':')
                      ? ` · ${lw.notes.split(':').slice(1).join(':').trim().substring(0, 40)}`
                      : ''}
                  </p>
                </div>
              </div>
            ))}

            {/* Empty state -- only when nothing at all */}
            {dayWorkouts.length === 0 && dayLoggedWorkouts.length === 0 && !dayIsRestDay && (
              <p style={{ fontSize: 13, color: 'var(--text-tertiary)', textAlign: 'center', padding: '12px 0' }}>
                No workouts yet
              </p>
            )}

            {/* Action buttons -- always visible */}
            <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
              <button
                onClick={() => openAddPicker()}
                style={{
                  flex: 1, padding: '12px 0', borderRadius: 12, border: 'none',
                  background: 'var(--accent)', color: '#fff',
                  fontSize: 14, fontWeight: 700, cursor: 'pointer',
                  display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
                }}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.5"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
                Add Workout
              </button>
              <button
                onClick={() => {
                  setSelectedDay(null);
                  navigate('/log-workout');
                }}
                style={{
                  flex: 1, padding: '12px 0', borderRadius: 12,
                  border: '1px solid var(--divider)', background: 'transparent',
                  color: 'var(--text-primary)', fontSize: 14, fontWeight: 600, cursor: 'pointer',
                  display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
                }}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                Log Other Workout
              </button>
            </div>
            <button
              onClick={() => { setSelectedDay(null); navigate('/build-workout'); }}
              style={{
                width: '100%', marginTop: 8, padding: '12px 0', borderRadius: 12,
                border: '1px dashed var(--divider)', background: 'transparent',
                color: 'var(--accent)', fontSize: 14, fontWeight: 700, cursor: 'pointer',
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
              }}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
              Build a workout
            </button>

            {/* Rest day toggle */}
            <div
              onClick={() => toggleRestDay(selectedDay)}
              style={{
                display: 'flex', alignItems: 'center', gap: 10, padding: '12px 14px', marginTop: 8,
                background: dayIsRestDay ? 'rgba(142,142,147,0.12)' : 'var(--bg-primary)',
                borderRadius: 12, cursor: 'pointer',
                border: dayIsRestDay ? '1px solid var(--text-tertiary)' : '1px solid var(--divider)',
              }}
            >
              <div style={{
                width: 20, height: 20, borderRadius: 4, flexShrink: 0,
                border: dayIsRestDay ? 'none' : '2px solid var(--text-tertiary)',
                background: dayIsRestDay ? 'var(--text-secondary)' : 'transparent',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                color: '#fff', fontSize: 14, fontWeight: 900,
              }}>
                {dayIsRestDay && '\u2713'}
              </div>
              <div>
                <p style={{ fontSize: 13, fontWeight: 700 }}>Rest Day</p>
                <p style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                  {dayIsRestDay ? 'Marked as a rest day' : 'Mark this as a planned rest day'}
                </p>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Add workout picker -- tabbed: Favourites / Recent / Browse Programs */}
      {selectedDay && showAddPicker && (() => {
        const favWorkouts = (favourites || []).filter(f => f.item_type === 'workout');
        const PICKER_TABS = [
          { id: 'favourites', label: 'Favourites', count: favWorkouts.length },
          { id: 'recent', label: 'Recent', count: recentWorkouts.length },
          { id: 'browse', label: 'Browse', count: exploreWorkouts.length },
        ];
        return (
          <div
            onClick={() => setShowAddPicker(false)}
            style={{
              position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', zIndex: 250,
              display: 'flex', alignItems: 'flex-end',
            }}
          >
            <div
              onClick={e => e.stopPropagation()}
              style={{
                background: 'var(--bg-card)', borderRadius: '20px 20px 0 0',
                width: '100%', maxWidth: 480, margin: '0 auto', padding: '16px 16px 32px',
                maxHeight: '85vh', overflow: 'auto',
              }}
            >
              <div style={{ width: 40, height: 4, borderRadius: 2, background: 'var(--divider)', margin: '0 auto 12px' }} />
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
                <h3 style={{ fontSize: 18, fontWeight: 700 }}>Add Workout</h3>
                <button
                  onClick={() => setShowAddPicker(false)}
                  style={{
                    background: 'var(--bg-primary)', border: 'none', borderRadius: 8,
                    padding: '6px 12px', color: 'var(--text-secondary)', fontSize: 13, fontWeight: 600, cursor: 'pointer',
                  }}
                >Back</button>
              </div>

              {/* Tabs */}
              <div style={{
                display: 'flex', gap: 0, background: 'var(--bg-primary)', borderRadius: 10,
                padding: 3, marginBottom: 16,
              }}>
                {PICKER_TABS.map(tab => (
                  <button
                    key={tab.id}
                    onClick={() => setAddPickerTab(tab.id)}
                    style={{
                      flex: 1, padding: '8px 0', borderRadius: 8, fontSize: 12, fontWeight: 600,
                      background: addPickerTab === tab.id ? 'var(--accent)' : 'transparent',
                      color: addPickerTab === tab.id ? '#000' : 'var(--text-secondary)',
                      border: 'none', cursor: 'pointer',
                    }}
                  >{tab.label}</button>
                ))}
              </div>

              {exploreLoading ? (
                <p style={{ fontSize: 13, color: 'var(--text-tertiary)', textAlign: 'center', padding: 20 }}>Loading...</p>
              ) : (
                <>
                  {/* Favourites tab */}
                  {addPickerTab === 'favourites' && (
                    favWorkouts.length === 0 ? (
                      <div style={{ textAlign: 'center', padding: '24px 0' }}>
                        <p style={{ fontSize: 28, marginBottom: 8 }}>&#9734;</p>
                        <p style={{ fontSize: 14, fontWeight: 600, marginBottom: 4 }}>No favourite workouts yet</p>
                        <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                          Tap the heart icon on any workout to save it here for quick access
                        </p>
                      </div>
                    ) : (
                      favWorkouts.map((fav) => (
                        <div
                          key={`fav-${fav.item_id}`}
                          onClick={() => addWorkoutToDay(fav.item_id)}
                          style={{
                            display: 'flex', alignItems: 'center', gap: 12, padding: '10px 0',
                            borderBottom: '1px solid var(--divider)', cursor: 'pointer',
                          }}
                        >
                          <div style={{ width: 48, flexShrink: 0 }}>
                            <WorkoutThumb
                              title={fav.item_title}
                              thumbnailUrl={fav.image_url}
                              aspectRatio="1/1"
                              borderRadius={8}
                              titleFontSize={8}
                            />
                          </div>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <p style={{ fontSize: 14, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {fav.item_title}
                            </p>
                            {fav.item_meta && (
                              <p style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{fav.item_meta}</p>
                            )}
                          </div>
                          <div style={{
                            width: 28, height: 28, borderRadius: '50%', flexShrink: 0,
                            background: 'var(--accent)', display: 'flex', alignItems: 'center', justifyContent: 'center',
                          }}>
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="3"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
                          </div>
                        </div>
                      ))
                    )
                  )}

                  {/* Recent tab */}
                  {addPickerTab === 'recent' && (
                    recentWorkouts.length === 0 ? (
                      <div style={{ textAlign: 'center', padding: '24px 0' }}>
                        <p style={{ fontSize: 28, marginBottom: 8 }}>&#128337;</p>
                        <p style={{ fontSize: 14, fontWeight: 600, marginBottom: 4 }}>No recent workouts</p>
                        <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                          Workouts you complete will appear here for quick re-scheduling
                        </p>
                      </div>
                    ) : (
                      recentWorkouts.map((rw) => (
                        <div
                          key={`recent-${rw.workout_id}`}
                          onClick={() => addWorkoutToDay(rw.workout_id)}
                          style={{
                            display: 'flex', alignItems: 'center', gap: 12, padding: '10px 0',
                            borderBottom: '1px solid var(--divider)', cursor: 'pointer',
                          }}
                        >
                          <div style={{ width: 48, flexShrink: 0 }}>
                            <WorkoutThumb
                              title={rw.title}
                              thumbnailUrl={rw.image_url}
                              aspectRatio="1/1"
                              borderRadius={8}
                              titleFontSize={8}
                            />
                          </div>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <p style={{ fontSize: 14, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {rw.title}
                            </p>
                            <p style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                              {rw.duration_mins ? `${rw.duration_mins} mins` : ''}{rw.body_parts ? ` · ${rw.body_parts}` : ''}
                            </p>
                          </div>
                          <div style={{
                            width: 28, height: 28, borderRadius: '50%', flexShrink: 0,
                            background: 'var(--accent)', display: 'flex', alignItems: 'center', justifyContent: 'center',
                          }}>
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="3"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
                          </div>
                        </div>
                      ))
                    )
                  )}

                  {/* Browse tab -- individual workouts from Explore sections, grouped by section */}
                  {addPickerTab === 'browse' && (
                    exploreWorkouts.length === 0 ? (
                      <div style={{ textAlign: 'center', padding: '24px 0' }}>
                        <p style={{ fontSize: 28, marginBottom: 8 }}>&#128270;</p>
                        <p style={{ fontSize: 14, fontWeight: 600, marginBottom: 4 }}>No workouts published yet</p>
                        <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                          Individual workouts added to Explore sections will appear here
                        </p>
                      </div>
                    ) : (() => {
                      // Group workouts by their explore section
                      const grouped = {};
                      exploreWorkouts.forEach(ew => {
                        const key = ew.section_title || 'Workouts';
                        if (!grouped[key]) grouped[key] = [];
                        grouped[key].push(ew);
                      });
                      return Object.entries(grouped).map(([sectionTitle, sectionWorkouts]) => (
                        <div key={sectionTitle} style={{ marginBottom: 12 }}>
                          <p style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-tertiary)', marginBottom: 8, textTransform: 'uppercase', letterSpacing: 0.3 }}>
                            {sectionTitle}
                          </p>
                          {sectionWorkouts.map((ew) => (
                            <div
                              key={`explore-${ew.id}`}
                              onClick={() => addWorkoutToDay(ew.id)}
                              style={{
                                display: 'flex', alignItems: 'center', gap: 12, padding: '10px 0',
                                borderBottom: '1px solid var(--divider)', cursor: 'pointer',
                              }}
                            >
                              <div style={{ width: 48, flexShrink: 0 }}>
                                <WorkoutThumb
                                  title={ew.title}
                                  thumbnailUrl={ew.image_url}
                                  aspectRatio="1/1"
                                  borderRadius={8}
                                  titleFontSize={8}
                                />
                              </div>
                              <div style={{ flex: 1, minWidth: 0 }}>
                                <p style={{ fontSize: 14, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                  {ew.title}
                                </p>
                                <p style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                                  {ew.duration ? `${ew.duration} mins` : ''}{ew.body_parts ? ` · ${ew.body_parts}` : ''}
                                </p>
                              </div>
                              <div style={{
                                width: 28, height: 28, borderRadius: '50%', flexShrink: 0,
                                background: 'var(--accent)', display: 'flex', alignItems: 'center', justifyContent: 'center',
                              }}>
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="3"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
                              </div>
                            </div>
                          ))}
                        </div>
                      ));
                    })()
                  )}
                </>
              )}
            </div>
          </div>
        );
      })()}

      {/* Move workout picker */}
      {movingWorkout && (
        <div
          onClick={() => setMovingWorkout(null)}
          style={{
            position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', zIndex: 300,
            display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20,
          }}
        >
          <div
            onClick={e => e.stopPropagation()}
            style={{
              background: 'var(--bg-card)', borderRadius: 20, padding: 20,
              maxWidth: 360, width: '100%',
            }}
          >
            <h3 style={{ fontSize: 16, fontWeight: 800, marginBottom: 4 }}>Schedule workout</h3>
            <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 16 }}>
              {movingWorkout.title}
            </p>

            <p style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-tertiary)', marginBottom: 8, textTransform: 'uppercase', letterSpacing: 0.3 }}>
              Pick a day
            </p>
            <div style={{ display: 'flex', justifyContent: 'space-around', marginBottom: 20 }}>
              {weekDates.map((date, i) => {
                const iso = localIso(date);
                const isOriginal = iso === movingWorkout.original_date;
                const isSelected = iso === moveTarget;
                return (
                  <div
                    key={i}
                    onClick={() => !isOriginal && setMoveTarget(iso)}
                    style={{
                      display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4,
                      cursor: isOriginal ? 'default' : 'pointer',
                      opacity: isOriginal ? 0.35 : 1,
                    }}
                  >
                    <span style={{ fontSize: 11, color: 'var(--text-secondary)', fontWeight: 600 }}>{DAYS[i]}</span>
                    <div style={{
                      width: 38, height: 38, borderRadius: '50%',
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                      fontSize: 14, fontWeight: 700,
                      background: isSelected ? 'var(--accent)' : 'transparent',
                      color: isSelected ? '#000' : 'var(--text-primary)',
                      border: isOriginal ? '2px dashed var(--text-tertiary)' : isSelected ? 'none' : '2px solid var(--divider)',
                    }}>
                      {date.getDate()}
                    </div>
                  </div>
                );
              })}
            </div>

            <div
              onClick={() => setMovePermanent(!movePermanent)}
              style={{
                display: 'flex', alignItems: 'center', gap: 10, padding: '12px 14px',
                background: movePermanent ? 'rgba(255,149,0,0.1)' : 'var(--bg-primary)',
                borderRadius: 12, cursor: 'pointer', marginBottom: 16,
                border: movePermanent ? '1px solid var(--accent-orange)' : '1px solid var(--divider)',
              }}
            >
              <div style={{
                width: 20, height: 20, borderRadius: 4, flexShrink: 0,
                border: movePermanent ? 'none' : '2px solid var(--text-tertiary)',
                background: movePermanent ? 'var(--accent-orange)' : 'transparent',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                color: '#fff', fontSize: 14, fontWeight: 900,
              }}>
                {movePermanent && '\u2713'}
              </div>
              <div>
                <p style={{ fontSize: 13, fontWeight: 700 }}>Save for all future weeks</p>
                <p style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                  {movePermanent ? 'This workout will always be on the new day' : 'Only moves it for this week'}
                </p>
              </div>
            </div>

            <div style={{ display: 'flex', gap: 10 }}>
              <button
                onClick={confirmMove}
                disabled={!moveTarget || moveSaving}
                style={{
                  flex: 1, padding: '12px 0', borderRadius: 12, border: 'none',
                  background: moveTarget ? 'var(--accent)' : 'var(--bg-primary)',
                  color: moveTarget ? '#000' : 'var(--text-tertiary)',
                  fontSize: 14, fontWeight: 700, cursor: moveTarget ? 'pointer' : 'default',
                }}
              >
                {moveSaving ? 'Scheduling...' : 'Confirm'}
              </button>
              <button
                onClick={() => setMovingWorkout(null)}
                style={{
                  padding: '12px 20px', borderRadius: 12,
                  background: 'var(--bg-primary)', color: 'var(--text-primary)',
                  border: '1px solid var(--divider)', fontSize: 14, fontWeight: 600, cursor: 'pointer',
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Workouts Section -- hidden when enhanced today is active (it shows sessions instead) */}
      {!hasEnhancedToday && <>
      <div className="section-header">
        <h2>Workouts</h2>
      </div>

      {/* Hero Workout Card -- only a real workout. When nothing is planned for
          today (no active program block, e.g. a fresh free signup) we show an
          empty-state prompt instead of a placeholder so it can't look like a
          fake assigned workout. */}
      {todayWorkout ? (
        <div
          className="card"
          onClick={() => todayWorkout.id && navigate(`/explore?workout=${todayWorkout.id}`)}
          style={{
            padding: 0, overflow: 'hidden', position: 'relative',
            background: 'var(--bg-card)',
            cursor: todayWorkout.id ? 'pointer' : 'default',
          }}
        >
          <WorkoutThumb
            title={todayWorkout.title}
            thumbnailUrl={todayWorkout.image_url}
            aspectRatio="1/1"
            borderRadius={0}
            titleFontSize={28}
          />
          <div style={{ padding: '14px 20px 18px', color: 'var(--text-primary)' }}>
            <h3 style={{ fontSize: 18, fontWeight: 700, marginBottom: 6 }}>
              {todayWorkout.title}
            </h3>
            <p style={{ color: 'var(--text-secondary)', fontSize: 13 }}>
              {todayWorkout.duration_mins} mins · {todayWorkout.body_parts}
            </p>
            {todayWorkout.intensity && (
              <span style={{
                fontSize: 10, fontWeight: 700, padding: '3px 10px', borderRadius: 10, marginTop: 8,
                display: 'inline-block',
                background: todayWorkout.intensity === 'High' ? 'rgba(255,69,58,0.2)' : 'rgba(61,255,210,0.15)',
                color: todayWorkout.intensity === 'High' ? '#FF453A' : 'var(--accent-mint-ink)',
              }}>
                {todayWorkout.intensity}
              </span>
            )}
          </div>
        </div>
      ) : currentDashboard && futureStart ? (
        <div className="card">
          <p style={{ fontWeight: 700 }}>Your program starts {futureStart}</p>
          <p style={{ marginTop: 4, fontSize: 13, color: 'var(--text-secondary)' }}>{activeProgram.program_title}</p>
        </div>
      ) : currentDashboard ? (
        <div
          className="card"
          onClick={() => navigate('/explore')}
          style={{ cursor: 'pointer', textAlign: 'center', padding: '28px 20px' }}
        >
          <div style={{ fontSize: 30, marginBottom: 8 }}>🧘</div>
          <p style={{ fontSize: 15, fontWeight: 700, marginBottom: 4 }}>No workout planned for today</p>
          <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
            Browse the library to start a program or pick a session.
          </p>
        </div>
      ) : (
        // Dashboard not loaded yet (first cold load): neutral skeleton so the
        // empty state doesn't flash in before the real workout resolves.
        <div className="card" style={{ height: 132, opacity: 0.5 }} />
      )}
      </>}
      {/* end of {!hasEnhancedToday} block. Nutrition cards + meal plan
          below always render - they were previously buried inside the
          enhanced-today gate which hid them for any client auto-enrolled
          in a program (i.e. every new signup). */}

      {/* Nutrition setup prompt - empty-state CTA shown when the client
          hasn't filled in the BMR inputs yet. Once they tap through and
          save, this card disappears and the calculated targets show in
          the Targets section / meal plan card. Auto-hides if the data
          is already on file. */}
      <NutritionSetupPromptCard profile={profile} token={token} onComplete={fetchDashboard} />

      {/* Daily Targets card - shown when EnhancedToday isn't rendering its
          own Targets card (i.e. no active training block, e.g. a brand-new
          self-onboarded client). Without this, free signups who completed
          onboarding saw no calorie target at all. The basic Mifflin target
          is free for everyone; EnhancedToday's card takes over once a block
          is active. Hidden if BMR isn't set yet (the prompt card shows then). */}
      {!hasEnhancedToday && profile?.calorie_target ? (
        <div className="card" style={{ marginTop: 12 }}>
          <div className="nutrition-targets-heading">
            <h3>Nutrition targets</h3>
            <button type="button" className="edit-targets" onClick={() => navigate('/profile?section=nutrition')}>Edit targets</button>
          </div>
          <div style={{ fontSize: 34, fontWeight: 800, color: 'var(--accent)', lineHeight: 1 }}>
            {profile.calorie_target.toLocaleString()}
            <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-tertiary)', marginLeft: 4 }}>kcal</span>
          </div>
          {(profile.protein_target || profile.fat_target || profile.carbs_target) && (
            <div style={{ display: 'flex', gap: 10, marginTop: 14 }}>
              {[
                { label: 'PROTEIN', g: profile.protein_target, color: '#85FFBA' },
                { label: 'FAT', g: profile.fat_target, color: '#FF6B8A' },
                { label: 'CARBS', g: profile.carbs_target, color: '#5AC8FA' },
              ].map((m) => (
                <div key={m.label} style={{ flex: 1, background: 'var(--bg-secondary, rgba(255,255,255,0.04))', borderRadius: 12, padding: '10px 8px', textAlign: 'center' }}>
                  <div style={{ fontSize: 18, fontWeight: 800, color: m.color }}>{m.g != null ? `${m.g}g` : '-'}</div>
                  <div style={{ fontSize: 9, fontWeight: 700, color: 'var(--text-tertiary)', letterSpacing: 0.6, marginTop: 2 }}>{m.label}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}



      {/* Today's Meal Plan strip removed 2026-04-29 - the plan title
          + schedule + week/day now appear inline on the Targets card
          via the mealPlan prop, and the Log Meals button on that card
          handles the tap-through. Single source of truth for the
          day's nutrition prescription. */}

      {/* Activity Section */}
      <div className="section-header">
        <h2>Activity</h2>
      </div>
      <div style={{ display: 'flex', gap: 12 }}>
        {/* Water - hidden when client toggles Water Intake off in
            Profile -> Reminders. Steps stays on its own and stretches
            to full width via flex when water is gone. */}
        {prefs.water_intake !== false && (
        <div className="card" style={{ flex: 1 }}>
          <div style={{
            width: 40, height: 40, borderRadius: 10,
            background: 'linear-gradient(135deg, #64D2FF, #0A84FF)', marginBottom: 8,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="white"><path d="M12 2.69l5.66 5.66a8 8 0 11-11.31 0z"/></svg>
          </div>
          <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>Water</p>
          <p style={{ fontSize: 18, fontWeight: 700 }}>
            {waterAmount.toLocaleString()} <span style={{ fontSize: 13, color: 'var(--text-secondary)', fontWeight: 400 }}>/ {(profile.water_target || 2500).toLocaleString()} ml</span>
          </p>
          <div style={{ height: 4, background: 'var(--divider)', borderRadius: 2, marginTop: 8 }}>
            <div style={{ height: '100%', width: `${Math.min(100, (waterAmount / (profile.water_target || 2500)) * 100)}%`, background: 'var(--water-blue)', borderRadius: 2, transition: 'width 0.3s' }} />
          </div>
          <button
            onClick={() => addWater(250)}
            style={{
              marginTop: 8, background: 'rgba(100,210,255,0.15)', border: 'none', borderRadius: 8,
              padding: '6px 0', width: '100%', color: 'var(--water-blue)', fontSize: 12, fontWeight: 600,
            }}
          >
            + 250ml
          </button>
        </div>
        )}
        {/* Steps */}
        <div className="card" style={{ flex: 1 }}>
          <div style={{
            width: 40, height: 40, borderRadius: 10,
            background: 'linear-gradient(135deg, #FF6B9D, #FF2D55)', marginBottom: 8,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="white"><path d="M13.5 5.5C14.59 5.5 15.5 4.59 15.5 3.5S14.59 1.5 13.5 1.5 11.5 2.41 11.5 3.5s.91 2 2 2zm-3.6 4.7L7.75 22h2.1l1.15-5.3L13 18v4h2v-5.5l-2-2.1.6-3c1.3 1.5 3.3 2.5 5.4 2.6v-2c-1.9 0-3.5-1-4.3-2.4l-1-1.6c-.4-.6-1-1-1.7-1-.3 0-.5.1-.8.1L6 9.8V14h2V11l1.9-.8z"/></svg>
          </div>
          <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>Steps</p>
          <p style={{ fontSize: 18, fontWeight: 700 }}>
            {stepsAmount.toLocaleString()} <span style={{ fontSize: 13, color: 'var(--text-secondary)', fontWeight: 400 }}>/ {(profile.step_target || 6000).toLocaleString()}</span>
          </p>
          <div style={{ height: 4, background: 'var(--divider)', borderRadius: 2, marginTop: 8 }}>
            <div style={{ height: '100%', width: `${Math.min(100, (stepsAmount / (profile.step_target || 6000)) * 100)}%`, background: 'var(--steps-pink)', borderRadius: 2, transition: 'width 0.3s' }} />
          </div>
          {showStepInput ? (
            <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
              <input
                type="number"
                inputMode="numeric"
                autoFocus
                value={stepInput}
                onChange={e => setStepInput(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && saveSteps()}
                placeholder="Steps today"
                style={{
                  flex: 1, minWidth: 0, background: 'var(--bg-input)', border: '1px solid var(--divider)',
                  borderRadius: 8, padding: '6px 8px', color: 'var(--text-primary)', fontSize: 12,
                }}
              />
              <button onClick={saveSteps} style={{
                background: 'var(--steps-pink)', border: 'none', borderRadius: 8, padding: '6px 10px',
                color: '#fff', fontSize: 12, fontWeight: 700, cursor: 'pointer',
              }}>Save</button>
            </div>
          ) : (
            <button
              onClick={() => setShowStepInput(true)}
              style={{
                marginTop: 8, background: 'rgba(255,107,157,0.15)', border: 'none', borderRadius: 8,
                padding: '6px 0', width: '100%', color: 'var(--steps-pink)', fontSize: 12, fontWeight: 600, cursor: 'pointer',
              }}
            >
              + Log steps
            </button>
          )}
        </div>
      </div>

      {/* Challenges & Levels hero card - sits below Activity */}
      <ChallengesCard token={token} onOpen={() => navigate('/challenges')} />

      {/* More Section */}
      <div className="section-header">
        <h2>More</h2>
      </div>
      {[
        { icon: '🏋️', label: 'Workout Planner', path: '/workout-planner' },
        { icon: '📅', label: 'Book Session', path: '/events?book=1' },
        { icon: '🔖', label: 'Favourites', path: '/favourites' },
        { icon: '🏃', label: 'Log Other Workout', path: '/log-workout' },
        // 'Downloaded Workouts' hidden until the App Store build - offline
        // downloads need the native (Capacitor) filesystem, not available on web.
      ].map(({ icon, label, path }) => (
        <div key={label} onClick={() => navigate(path)} className="card-sm" style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', cursor: 'pointer'
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <span style={{ fontSize: 20 }}>{icon}</span>
            <span style={{ fontSize: 15, fontWeight: 500 }}>{label}</span>
          </div>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="2"><polyline points="9 18 15 12 9 6"/></svg>
        </div>
      ))}

      {/* Skip daily_checkin notifications when the client toggles
          Daily Check-in off in Profile -> Reminders. Other notification
          kinds (announcement, offer, challenge, custom) still show
          regardless because those are coach-driven business comms,
          not the optional check-in nudge. */}
      {(() => {
        const visibleNotifs = notifications.filter(
          (n) => prefs.daily_checkin !== false || n.kind !== 'daily_checkin',
        );
        if (visibleNotifs.length === 0) return null;
        const head = visibleNotifs[0];
        return (
          <NotificationPopup
            notification={head}
            onDismiss={() => dismissNotification(head)}
            onCompleteCheckin={(payload) => completeCheckin(head, payload)}
          />
        );
      })()}
    </div>
  );
}

const CATEGORY_COLORS = {
  BURN: '#FF453A', LIFT: '#FF8C00', MOVE: '#85FFBA',
  FLEX: '#5AC8FA', NUTRITION: '#34C759', SLEEP: '#AF52DE',
};
// Colour per level - a warm-to-cool climb so the tile colour itself
// communicates the user's progress on that category at a glance.
const LEVEL_COLORS = {
  0: '#94a3b8',  // slate (untested)
  1: '#fb7185',  // rose
  2: '#fb923c',  // amber
  3: '#facc15',  // gold
  4: '#22c55e',  // emerald
  5: '#8b5cf6',  // violet - mastery
};
const challengesCache = { data: null };
// Clear on logout so the next user doesn't briefly see the previous one's
// benchmark levels (this is only a synchronous render seed; the network layer
// in apiCache already clears its own cache on the same event).
if (typeof window !== 'undefined') {
  window.addEventListener('am-logout', () => { challengesCache.data = null; });
}

function ChallengesCard({ token, onOpen }) {
  const [data, setData] = useState(challengesCache.data);
  useEffect(() => {
    if (!token) return;
    cachedGet('/api/benchmarks', { headers: { Authorization: `Bearer ${token}` }, ttl: 60_000 })
      .then(d => { if (d) { challengesCache.data = d; setData(d); } });
  }, [token]);

  const categories = data?.categories || [];
  const totalBenchmarks = categories.reduce((s, c) => s + c.benchmarks.length, 0);
  const avgLevel = totalBenchmarks > 0
    ? categories.reduce((s, c) => s + c.benchmarks.reduce((s2, b) => s2 + (b.current_level || 0), 0), 0) / totalBenchmarks
    : 0;

  return (
    <div
      onClick={onOpen}
      className="card"
      style={{ marginTop: 8, marginBottom: 12, padding: 16, cursor: 'pointer' }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: categories.length > 0 ? 12 : 0 }}>
        <div style={{
          width: 40, height: 40, borderRadius: 10,
          background: 'rgba(133,255,186,0.15)', color: 'var(--accent-mint)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 20,
        }}>🏆</div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <p style={{ fontSize: 15, fontWeight: 800 }}>Challenges & Levels</p>
          <p style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
            {totalBenchmarks > 0 ? `${totalBenchmarks} tests · avg Lv ${avgLevel.toFixed(1)}/5` : 'Track benchmarks & climb the ladder'}
          </p>
        </div>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="2">
          <polyline points="9 18 15 12 9 6"/>
        </svg>
      </div>

      {categories.length > 0 && (
        <div style={{ display: 'flex', gap: 8 }}>
          {categories.slice(0, 3).map(c => {
            const avg = c.benchmarks.reduce((s, b) => s + (b.current_level || 0), 0) / c.benchmarks.length;
            const lv = Math.round(avg);
            const color = LEVEL_COLORS[lv] || LEVEL_COLORS[0];
            return (
              <div key={c.category} style={{
                flex: 1, padding: '10px 10px', borderRadius: 10, textAlign: 'center',
                background: `linear-gradient(180deg, ${color}33, ${color}0F)`,
                border: `1px solid ${color}66`,
                borderTop: `3px solid ${color}`,
              }}>
                <p style={{ fontSize: 9, fontWeight: 800, color, letterSpacing: 0.8, marginBottom: 2 }}>
                  {c.category}
                </p>
                <p style={{ fontSize: 16, fontWeight: 900, color: 'var(--text-primary)' }}>
                  LV {lv}
                </p>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────
// Onboarding checklist
// ─────────────────────────────────────────────────────────────────────
// 5 first-action tasks shown to new clients on Home. Each task auto-
// detects from real signals (quiz attempted, goals set, check-in
// submitted, message sent) plus one manual task (community welcome).
// Auto-hides once all 5 are done so it doesn't clutter Home for
// established clients.
function OnboardingChecklistCard({ token, onStatusChange }) {
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [marking, setMarking] = useState(null);
  const [confirmingDismiss, setConfirmingDismiss] = useState(false);
  const [dismissing, setDismissing] = useState(false);

  const fetchChecklist = () => {
    fetch('/api/onboarding/checklist', { headers: { Authorization: `Bearer ${token}` } })
      .then(r => r.ok ? r.json() : null)
      .then(setData)
      .catch(() => {});
  };
  useEffect(fetchChecklist, [token]);

  const markComplete = async (key) => {
    setMarking(key);
    await fetch(`/api/onboarding/checklist/${key}/complete`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` },
    });
    fetchChecklist();
    setMarking(null);
  };

  const confirmDismiss = async () => {
    setDismissing(true);
    await fetch('/api/onboarding/checklist/dismiss', {
      method: 'POST', headers: { Authorization: `Bearer ${token}` },
    });
    setDismissing(false);
    setConfirmingDismiss(false);
    fetchChecklist();
    // Let Home re-fetch its onboarding status so Today's Tasks unhides
    // immediately. Without this it stays hidden until the next reload.
    if (onStatusChange) onStatusChange();
  };

  if (!data || data.all_done || data.dismissed) return null;

  const pct = Math.round((data.done / data.total) * 100);

  return (
    <div className="card" style={{
      marginTop: 12, padding: 0, overflow: 'hidden',
      border: '1.5px solid rgba(255,140,0,0.30)',
      background: 'linear-gradient(135deg, rgba(255,140,0,0.08) 0%, rgba(255,140,0,0.02) 100%)',
    }}>
      <div style={{ padding: '14px 16px', borderBottom: '1px solid var(--divider)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{
            width: 40, height: 40, borderRadius: 10, flexShrink: 0,
            background: 'rgba(255,140,0,0.18)', color: 'var(--accent)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            fontSize: 18,
          }}>🚀</div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <p style={{ fontSize: 14, fontWeight: 700 }}>Get started</p>
            <p style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
              {data.done} of {data.total} complete · {pct}%
            </p>
          </div>
          <button
            onClick={() => setConfirmingDismiss(true)}
            aria-label="Dismiss get started checklist"
            style={{
              width: 28, height: 28, borderRadius: '50%', flexShrink: 0,
              background: 'transparent', border: 'none', color: 'var(--text-tertiary)',
              fontSize: 20, lineHeight: 1, cursor: 'pointer',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}
          >×</button>
        </div>
        <div style={{ height: 6, background: 'rgba(255,255,255,0.08)', borderRadius: 3, marginTop: 12, overflow: 'hidden' }}>
          <div style={{ height: '100%', width: `${pct}%`, background: 'var(--accent)', borderRadius: 3, transition: 'width 0.3s' }} />
        </div>
      </div>
      {confirmingDismiss && (
        <div
          onClick={() => !dismissing && setConfirmingDismiss(false)}
          style={{
            position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', zIndex: 200,
            display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20,
          }}
        >
          <div
            onClick={e => e.stopPropagation()}
            style={{
              background: 'var(--bg-card)', borderRadius: 16, padding: 22,
              maxWidth: 360, width: '100%', border: '1px solid var(--divider)',
            }}
          >
            <p style={{ fontSize: 16, fontWeight: 800, marginBottom: 8 }}>Skip the Get Started checklist?</p>
            <p style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5, marginBottom: 18 }}>
              These five steps are the most efficient way to set up your training. You can always pick them up later
              from your settings, but skipping now means you'll be working without a baseline, goals, or your coach's
              support channel open.
            </p>
            <div style={{ display: 'flex', gap: 10 }}>
              <button
                onClick={() => setConfirmingDismiss(false)}
                disabled={dismissing}
                style={{
                  flex: 1, padding: '12px 0', borderRadius: 10, border: 'none',
                  background: 'var(--accent)', color: '#fff', fontSize: 14, fontWeight: 700, cursor: 'pointer',
                }}
              >Keep checklist</button>
              <button
                onClick={confirmDismiss}
                disabled={dismissing}
                style={{
                  flex: 1, padding: '12px 0', borderRadius: 10,
                  border: '1px solid var(--divider)', background: 'transparent',
                  color: 'var(--text-secondary)', fontSize: 14, fontWeight: 600,
                  cursor: dismissing ? 'default' : 'pointer', opacity: dismissing ? 0.5 : 1,
                }}
              >{dismissing ? 'Hiding...' : 'Skip anyway'}</button>
            </div>
          </div>
        </div>
      )}

      <div style={{ padding: '4px 0' }}>
        {data.tasks.map(t => (
          <div
            key={t.key}
            style={{
              display: 'flex', alignItems: 'flex-start', gap: 12,
              padding: '12px 16px', borderBottom: '1px solid rgba(255,255,255,0.04)',
            }}
          >
            <div style={{
              width: 24, height: 24, borderRadius: '50%', flexShrink: 0, marginTop: 2,
              background: t.completed ? 'var(--accent-mint)' : 'transparent',
              border: t.completed ? 'none' : '1.5px solid var(--divider)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}>
              {t.completed && <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#000" strokeWidth="3"><polyline points="20 6 9 17 4 12"/></svg>}
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <p style={{
                fontSize: 13, fontWeight: 600,
                textDecoration: t.completed ? 'line-through' : 'none',
                color: t.completed ? 'var(--text-secondary)' : 'var(--text-primary)',
              }}>{t.title}</p>
              {!t.completed && (
                <p style={{ fontSize: 11, color: 'var(--text-tertiary)', lineHeight: 1.4, marginTop: 2 }}>{t.description}</p>
              )}
              {!t.completed && (
                <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                  <button
                    onClick={() => navigate(t.cta_route)}
                    style={{
                      padding: '6px 12px', borderRadius: 8, border: 'none',
                      background: 'var(--accent)', color: '#fff',
                      fontSize: 12, fontWeight: 700, cursor: 'pointer',
                    }}
                  >{t.cta_label}</button>
                  {t.manual && (
                    <button
                      onClick={() => markComplete(t.key)}
                      disabled={marking === t.key}
                      style={{
                        padding: '6px 12px', borderRadius: 8,
                        border: '1px solid var(--divider)', background: 'transparent',
                        color: 'var(--text-secondary)', fontSize: 12, fontWeight: 600, cursor: 'pointer',
                      }}
                    >{marking === t.key ? '…' : 'Mark done'}</button>
                  )}
                </div>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────
// Nutrition setup prompt
// ─────────────────────────────────────────────────────────────────────
// Empty-state CTA for clients who haven't filled in the BMR inputs.
// Auto-hides once any of sex/height_cm/weight_kg is missing - i.e. as
// soon as the modal saves a complete set, the card disappears on the
// next dashboard fetch.
//
// We deliberately don't gate this by tier. The basic Mifflin calc is
// free for every signup; recipes + meal plans + the smart_targets
// training/rest day swap stay paid (see EnhancedToday's Targets card).
//
// New signups going through onboarding already fill these in, so this
// card only fires for:
//  - Clients who signed up before the BMR feature shipped
//  - Anyone who skipped the questions for some reason
//
// Tapping the CTA opens a modal with all 4 questions on one screen.
// 30-second flow as Dan asked for.
function NutritionSetupPromptCard({ profile, token, onComplete }) {
  const [open, setOpen] = useState(false);
  // Hide once the metrics are set OR the client has completed onboarding -
  // finishing the sign-up questions counts as "set up", so we don't nag a
  // user who already answered them on the way in.
  const hasMetrics = profile?.sex && profile?.height_cm && profile?.weight_kg;
  const isSetUp = hasMetrics || !!profile?.onboarding_complete;
  if (isSetUp) return null;

  return (
    <>
      <div
        onClick={() => setOpen(true)}
        className="card"
        style={{
          marginTop: 12,
          cursor: 'pointer',
          background: 'linear-gradient(135deg, rgba(133,255,186,0.10) 0%, rgba(133,255,186,0.04) 100%)',
          border: '1.5px solid rgba(133,255,186,0.30)',
          display: 'flex', alignItems: 'center', gap: 14,
        }}
      >
        <div style={{
          width: 44, height: 44, borderRadius: 12,
          background: 'rgba(133,255,186,0.18)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          flexShrink: 0, fontSize: 22,
        }}>🥗</div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <p style={{ fontSize: 14, fontWeight: 800, color: 'var(--text-primary)' }}>
            Calculate your daily targets
          </p>
          <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
            4 quick questions. Sets your kcal + macro goals.
          </p>
        </div>
        <div style={{
          padding: '6px 12px', borderRadius: 999,
          background: 'var(--accent-mint)', color: '#000',
          fontSize: 11, fontWeight: 800, letterSpacing: 0.4,
        }}>SET UP</div>
      </div>

      {open && (
        <NutritionSetupModal
          profile={profile}
          token={token}
          onClose={() => setOpen(false)}
          onSaved={() => { setOpen(false); onComplete?.(); }}
        />
      )}
    </>
  );
}

// Modal with the 4 BMR-input questions on a single scrollable screen.
// Live preview at the bottom shows the calculated daily target as the
// user answers - same calc the server runs on save, so the user sees
// what they're committing to before they hit Calculate.
function NutritionSetupModal({ profile, token, onClose, onSaved }) {
  const [form, setForm] = useState({
    sex: profile?.sex || '',
    age: profile?.age || '',
    height_cm: profile?.height_cm || '',
    weight_kg: profile?.weight_kg || '',
    activity_level: profile?.activity_level || 'moderate',
    eating_style: profile?.eating_style || 'balanced',
  });
  const [heightUnit, setHeightUnit] = useState('cm');
  const [weightUnit, setWeightUnit] = useState('kg');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  const setField = (k, v) => setForm(prev => ({ ...prev, [k]: v }));

  const preview = useMemo(() => calculateTargets({
    sex: form.sex,
    weight_kg: Number(form.weight_kg),
    height_cm: Number(form.height_cm),
    age: Number(form.age),
    activity_level: form.activity_level,
    eating_style: form.eating_style,
  }), [form]);

  const ftIn = cmToFtIn(Number(form.height_cm));
  const canSave = form.sex && form.age && form.height_cm && form.weight_kg;

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch('/api/nutrition/targets', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sex: form.sex,
          age: Number(form.age),
          height_cm: Number(form.height_cm),
          weight_kg: Number(form.weight_kg),
          activity_level: form.activity_level,
          eating_style: form.eating_style,
          targets_custom: 0,
        }),
      });
      if (!res.ok) throw new Error('Save failed');
      onSaved();
    } catch (err) {
      console.error(err);
      setError('Could not save. Try again.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div onClick={onClose} style={{
      position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', zIndex: 200,
      display: 'flex', alignItems: 'flex-end', justifyContent: 'center',
    }}>
      <div onClick={e => e.stopPropagation()} style={{
        background: 'var(--bg-card)', borderRadius: '20px 20px 0 0',
        width: '100%', maxWidth: 480, padding: '14px 16px 28px',
        maxHeight: '92vh', overflow: 'auto',
      }}>
        <div style={{ width: 40, height: 4, borderRadius: 2, background: 'var(--divider)', margin: '0 auto 14px' }} />
        <h2 style={{ fontSize: 20, fontWeight: 800, marginBottom: 4 }}>Daily nutrition targets</h2>
        <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 18 }}>
          We use the Mifflin-St Jeor formula to set your kcal + macros. Editable later in Profile.
        </p>

        {/* Sex */}
        <NutFieldLabel>Biological sex</NutFieldLabel>
        <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
          {SEX_OPTIONS.map(o => (
            <button
              key={o.value}
              onClick={() => setField('sex', o.value)}
              style={{
                flex: 1, padding: '12px 0', borderRadius: 10, fontSize: 14, fontWeight: 700,
                background: form.sex === o.value ? 'var(--accent)' : 'rgba(255,255,255,0.05)',
                color: form.sex === o.value ? '#fff' : 'var(--text-primary)',
                border: 'none', cursor: 'pointer',
              }}
            >{o.label}</button>
          ))}
        </div>

        {/* Age */}
        <NutFieldLabel>Age</NutFieldLabel>
        <input
          type="number" min={18} max={110} inputMode="numeric"
          placeholder="35"
          value={form.age}
          onChange={e => setField('age', e.target.value)}
          style={nutModalField}
        />

        {/* Height */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 14, marginBottom: 6 }}>
          <NutFieldLabel inline>Height</NutFieldLabel>
          <UnitPills2 options={['cm', 'ft/in']} value={heightUnit} onChange={setHeightUnit} />
        </div>
        {heightUnit === 'cm' ? (
          <input
            type="number" min={100} max={230} inputMode="numeric"
            placeholder="175"
            value={form.height_cm}
            onChange={e => setField('height_cm', e.target.value)}
            style={nutModalField}
          />
        ) : (
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              type="number" min={3} max={7} inputMode="numeric" placeholder="ft"
              value={ftIn.ft ?? ''}
              onChange={e => {
                const f = parseInt(e.target.value, 10);
                if (!Number.isFinite(f)) { setField('height_cm', ''); return; }
                setField('height_cm', ftInToCm(f, ftIn.in || 0));
              }}
              style={{ ...nutModalField, flex: 1 }}
            />
            <input
              type="number" min={0} max={11} inputMode="numeric" placeholder="in"
              value={ftIn.in ?? ''}
              onChange={e => {
                const i = parseInt(e.target.value, 10);
                if (!Number.isFinite(i)) { setField('height_cm', ''); return; }
                setField('height_cm', ftInToCm(ftIn.ft || 0, i));
              }}
              style={{ ...nutModalField, flex: 1 }}
            />
          </div>
        )}

        {/* Weight */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 14, marginBottom: 6 }}>
          <NutFieldLabel inline>Weight</NutFieldLabel>
          <UnitPills2 options={['kg', 'lbs']} value={weightUnit} onChange={setWeightUnit} />
        </div>
        <input
          type="number" min={30} max={250} step={0.1} inputMode="decimal"
          placeholder={weightUnit === 'kg' ? '70' : '155'}
          value={
            weightUnit === 'kg'
              ? form.weight_kg
              : (form.weight_kg ? kgToLbs(Number(form.weight_kg)) : '')
          }
          onChange={e => {
            const n = parseFloat(e.target.value);
            if (!Number.isFinite(n)) { setField('weight_kg', ''); return; }
            setField('weight_kg', weightUnit === 'kg' ? n : lbsToKg(n));
          }}
          style={nutModalField}
        />

        {/* Activity */}
        <NutFieldLabel style={{ marginTop: 18 }}>Daily activity (outside training)</NutFieldLabel>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {ACTIVITY_LEVELS.map(a => {
            const sel = form.activity_level === a.value;
            return (
              <button
                key={a.value}
                onClick={() => setField('activity_level', a.value)}
                style={{
                  textAlign: 'left', padding: '10px 12px', borderRadius: 10, cursor: 'pointer',
                  background: sel ? 'rgba(255,140,0,0.12)' : 'rgba(255,255,255,0.04)',
                  border: `1.5px solid ${sel ? 'var(--accent)' : 'rgba(255,255,255,0.08)'}`,
                  color: 'var(--text-primary)',
                }}
              >
                <div style={{ fontSize: 13, fontWeight: 700 }}>{a.label}</div>
                <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 2 }}>{a.hint}</div>
              </button>
            );
          })}
        </div>

        {/* Eating style */}
        <NutFieldLabel style={{ marginTop: 18 }}>Eating style</NutFieldLabel>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {EATING_STYLES.map(s => {
            const sel = form.eating_style === s.value;
            return (
              <button
                key={s.value}
                onClick={() => setField('eating_style', s.value)}
                style={{
                  textAlign: 'left', padding: '10px 12px', borderRadius: 10, cursor: 'pointer',
                  background: sel ? 'rgba(255,140,0,0.12)' : 'rgba(255,255,255,0.04)',
                  border: `1.5px solid ${sel ? 'var(--accent)' : 'rgba(255,255,255,0.08)'}`,
                  color: 'var(--text-primary)',
                }}
              >
                <div style={{ fontSize: 13, fontWeight: 700 }}>{s.label}</div>
                <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 2 }}>{s.hint}</div>
              </button>
            );
          })}
        </div>

        {/* Live preview */}
        {preview.calorie_target && (
          <div style={{
            marginTop: 18, padding: 14, borderRadius: 12,
            background: 'rgba(133,255,186,0.06)', border: '1px solid rgba(133,255,186,0.22)',
            textAlign: 'center',
          }}>
            <p style={{ fontSize: 10, letterSpacing: 1.6, color: 'rgba(133,255,186,0.85)', fontWeight: 800 }}>YOUR TARGET</p>
            <div style={{ fontSize: 28, fontWeight: 900, color: 'var(--text-primary)', marginTop: 4, lineHeight: 1 }}>
              {preview.calorie_target.toLocaleString()} <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-tertiary)' }}>kcal</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-around', marginTop: 10, gap: 8 }}>
              <span style={{ fontSize: 12, color: '#FF6B9D', fontWeight: 800 }}>{preview.protein_target}g <span style={{ color: 'var(--text-tertiary)', fontWeight: 600 }}>P</span></span>
              <span style={{ fontSize: 12, color: '#FFD166', fontWeight: 800 }}>{preview.fat_target}g <span style={{ color: 'var(--text-tertiary)', fontWeight: 600 }}>F</span></span>
              <span style={{ fontSize: 12, color: '#85FFBA', fontWeight: 800 }}>{preview.carbs_target}g <span style={{ color: 'var(--text-tertiary)', fontWeight: 600 }}>C</span></span>
            </div>
          </div>
        )}

        {error && (
          <p style={{ fontSize: 12, color: 'var(--error)', marginTop: 12, textAlign: 'center' }}>{error}</p>
        )}

        <div style={{ display: 'flex', gap: 10, marginTop: 18 }}>
          <button
            onClick={onClose}
            style={{
              padding: '12px 18px', borderRadius: 12, border: 'none',
              background: 'rgba(255,255,255,0.06)', color: 'var(--text-primary)',
              fontSize: 14, fontWeight: 600, cursor: 'pointer',
            }}
          >Cancel</button>
          <button
            onClick={save}
            disabled={!canSave || saving}
            style={{
              flex: 1, padding: '12px 18px', borderRadius: 12, border: 'none',
              background: 'var(--accent)', color: '#fff',
              fontSize: 14, fontWeight: 800, cursor: canSave ? 'pointer' : 'default',
              opacity: !canSave || saving ? 0.5 : 1,
            }}
          >{saving ? 'Saving...' : 'Calculate my targets'}</button>
        </div>
      </div>
    </div>
  );
}

function NutFieldLabel({ children, inline, style }) {
  return (
    <label style={{
      fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)',
      letterSpacing: 0.3,
      display: inline ? 'inline' : 'block',
      marginBottom: inline ? 0 : 6,
      ...(style || {}),
    }}>{children}</label>
  );
}

function UnitPills2({ options, value, onChange }) {
  return (
    <div style={{ display: 'inline-flex', background: 'rgba(255,255,255,0.06)', borderRadius: 8, padding: 2 }}>
      {options.map(opt => (
        <button
          key={opt}
          onClick={() => onChange(opt)}
          style={{
            padding: '4px 10px', fontSize: 11, fontWeight: 700, borderRadius: 6, border: 'none', cursor: 'pointer',
            background: value === opt ? 'var(--accent)' : 'transparent',
            color: value === opt ? '#fff' : 'var(--text-tertiary)',
          }}
        >{opt}</button>
      ))}
    </div>
  );
}

const nutModalField = {
  width: '100%',
  padding: '12px 14px',
  fontSize: 18,
  fontWeight: 700,
  background: 'rgba(255,255,255,0.05)',
  border: '1.5px solid rgba(255,255,255,0.12)',
  borderRadius: 10,
  color: 'var(--text-primary)',
  outline: 'none',
};

const weekNavBtn = {
  width: 44, height: 32, borderRadius: 10, border: 'none', background: 'transparent',
  color: 'var(--text-primary)', fontSize: 22, lineHeight: 1, cursor: 'pointer',
};
