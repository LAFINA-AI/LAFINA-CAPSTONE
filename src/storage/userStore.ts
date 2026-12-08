import {generateId} from '../utils';
import {secureKeystore} from '../utils/keystore';
import {db, DatabaseTransaction} from './database';
import {
  hashPassword,
  normalizeEmail,
  validatePassword,
  verifyPassword,
} from './authUtils';
import {GUEST_USER_ID, GUEST_USERNAME} from '../constants';
import {syncOutboxStore} from './syncOutboxStore';
import {
  buildProfileSyncPayload,
  normalizeAvatarSeed,
} from './profileSyncPayload';
import {noteSessionChange} from './sessionEpoch';
import {restoreActivePresentationOnSessionExit} from './presentationSnapshot';

export interface User {
  id: string;
  username: string;
  email: string | null;
  role: string;
  isNewUser: boolean;
  timeFormat24h: boolean;
  weekStartsMonday: boolean;
  darkModeEnabled: boolean;
  cloudAccountId: string | null;
  isCloudLinked: boolean;
  cloudLinkedAt: string | null;
  avatarUri: string | null;
  avatarSeed?: string | null;
  createdAt: string;
  updatedAt: string;
}

interface StoredUserRow {
  [key: string]: unknown;
}

const mapStoredUser = (row: StoredUserRow): User => ({
  id: String(row.id),
  username: String(row.username),
  email: typeof row.email === 'string' ? row.email : null,
  role: typeof row.role === 'string' ? row.role : 'student',
  isNewUser: row.is_new_user === 1,
  timeFormat24h: false,
  weekStartsMonday: row.week_starts_monday === 1,
  darkModeEnabled: row.dark_mode === 1,
  cloudAccountId:
    typeof row.cloud_account_id === 'string' ? row.cloud_account_id : null,
  isCloudLinked: row.cloud_linked === 1,
  cloudLinkedAt:
    typeof row.cloud_linked_at === 'string' ? row.cloud_linked_at : null,
  avatarUri:
    typeof row.avatar_uri === 'string' && row.avatar_uri
      ? row.avatar_uri
      : null,
  avatarSeed: normalizeAvatarSeed(row.avatar_seed),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

const enqueueProfileMutation = (
  userId: string,
  operation: 'create' | 'update',
  tx: DatabaseTransaction,
): void => {
  if (userId === GUEST_USER_ID) return;
  syncOutboxStore.enqueueMutation(
    userId,
    'profile',
    'profile',
    operation,
    buildProfileSyncPayload(userId, tx),
    'account',
    userId,
    tx,
  );
};

export const userStore = {
  /**
   * Creates or restores the persistent offline guest account.
   */
  createGuestUser: (): User => {
    const now = new Date().toISOString();
    try {
      const existing = db.executeSync('SELECT * FROM users WHERE id = ?', [
        GUEST_USER_ID,
      ]);
      if (existing.rows && existing.rows.length > 0) {
        return mapStoredUser(existing.rows[0]);
      }
      db.executeSync(
        `INSERT OR IGNORE INTO users (
           id, username, email, role, is_new_user, time_format_24h,
           week_starts_monday, dark_mode, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [GUEST_USER_ID, GUEST_USERNAME, null, 'guest', 1, 0, 0, 0, now, now],
      );
      const result = db.executeSync('SELECT * FROM users WHERE id = ?', [
        GUEST_USER_ID,
      ]);
      if (result.rows && result.rows.length > 0) {
        const row = result.rows[0];
        return mapStoredUser(row);
      }
    } catch (error) {
      console.error('Error creating guest user:', error);
      throw error;
    }

    // Only the test adapter returns no row. Real storage must not invent a profile.
    if (!db.isFallback()) {
      throw new Error('The guest profile could not be read back after saving.');
    }

    return {
      id: GUEST_USER_ID,
      username: GUEST_USERNAME,
      email: null,
      role: 'guest',
      isNewUser: true,
      avatarUri: null,
      avatarSeed: null,
      timeFormat24h: false,
      weekStartsMonday: false,
      darkModeEnabled: false,
      cloudAccountId: null,
      isCloudLinked: false,
      cloudLinkedAt: null,
      createdAt: now,
      updatedAt: now,
    };
  },

  isGuest: (userId: string): boolean => {
    return userId === GUEST_USER_ID;
  },

  register: async (
    username: string,
    email: string,
    password: string,
  ): Promise<string> => {
    const passwordValidation = validatePassword(password);
    if (!passwordValidation.isValid) {
      throw new Error(
        passwordValidation.error || 'Password validation failed.',
      );
    }

    const normalizedEmail = normalizeEmail(email);
    const now = new Date().toISOString();

    const existing = db.executeSync(
      'SELECT 1 FROM users WHERE email IS NOT NULL AND lower(trim(email)) = ? LIMIT 1',
      [normalizedEmail],
    ).rows?.[0];
    if (existing) {
      throw new Error('Email already registered');
    }

    const id = generateId('user');
    const hash = await hashPassword(password);

    try {
      db.transactionSync(tx => {
        tx.executeSync(
          `INSERT INTO users (
             id, username, email, password_hash, role, is_new_user, time_format_24h,
             week_starts_monday, dark_mode, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            username,
            normalizedEmail,
            hash,
            'student',
            1,
            0,
            0,
            0,
            now,
            now,
          ],
        );
        enqueueProfileMutation(id, 'create', tx);
      });
      return id;
    } catch (error) {
      console.error('Error registering user:', error);
      throw error;
    }
  },

  createFromCloud: async (input: {
    email: string;
    password: string;
    cloudAccountId: string;
    role: string;
  }): Promise<string> => {
    const normalizedEmail = normalizeEmail(input.email);
    if (!normalizedEmail)
      throw new Error('A cloud account needs an email address.');
    if (!input.cloudAccountId) throw new Error('A cloud account needs its id.');
    const hash = await hashPassword(input.password);
    const now = new Date().toISOString();
    const placeholderName = normalizedEmail.split('@')[0] || 'LAFINA user';
    const id = generateId('user');

    db.transactionSync(tx => {
      const clash = tx.executeSync(
        'SELECT 1 FROM users WHERE (email IS NOT NULL AND lower(trim(email)) = ?) OR cloud_account_id = ? LIMIT 1',
        [normalizedEmail, input.cloudAccountId],
      ).rows?.[0];
      if (clash) {
        throw new Error('This account is already on this phone.');
      }
      tx.executeSync(
        `INSERT INTO users (
           id, username, email, password_hash, role, is_new_user, time_format_24h,
           week_starts_monday, dark_mode, cloud_account_id, cloud_linked, cloud_linked_at,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, ?, 1, ?, ?, ?)`,
        [
          id,
          placeholderName,
          normalizedEmail,
          hash,
          input.role || 'student',
          input.cloudAccountId,
          now,
          now,
          now,
        ],
      );
    });
    return id;
  },

  login: async (email: string, password: string): Promise<User | null> => {
    try {
      const normalizedEmail = normalizeEmail(email);
      const userRow = db.executeSync(
        'SELECT * FROM users WHERE email IS NOT NULL AND lower(trim(email)) = ? LIMIT 1',
        [normalizedEmail],
      ).rows?.[0] as StoredUserRow | undefined;
      if (!userRow) {
        return null;
      }

      const isValid = await verifyPassword(
        password,
        String(userRow.password_hash ?? ''),
      );
      if (!isValid) {
        return null;
      }

      return mapStoredUser(userRow);
    } catch (error) {
      console.error('Error logging in user:', error);
      return null;
    }
  },

  getUserByEmail: (email: string): User | null => {
    const normalizedEmail = normalizeEmail(email);
    try {
      const row = db.executeSync(
        'SELECT * FROM users WHERE email IS NOT NULL AND lower(trim(email)) = ? LIMIT 1',
        [normalizedEmail],
      ).rows?.[0] as StoredUserRow | undefined;
      return row ? mapStoredUser(row) : null;
    } catch (error) {
      console.error('Error fetching user by email:', error);
      return null;
    }
  },

  getCurrentUserOrThrow: (): User | null => {
    const sessionResult = db.executeSync('SELECT * FROM active_session');
    if (sessionResult.rows && sessionResult.rows.length > 0) {
      const userId = String(sessionResult.rows[0].user_id);
      const userResult = db.executeSync('SELECT * FROM users WHERE id = ?', [
        userId,
      ]);
      if (userResult.rows && userResult.rows.length > 0) {
        return mapStoredUser(userResult.rows[0]);
      }
      return null;
    }
    return null;
  },

  getCurrentUser: (): User | null => {
    try {
      const sessionResult = db.executeSync('SELECT * FROM active_session');
      if (sessionResult.rows && sessionResult.rows.length > 0) {
        const userId = String(sessionResult.rows[0].user_id);
        return userStore.getUserById(userId);
      }
      return null;
    } catch (error) {
      console.error('Error fetching current user session:', error);
      return null;
    }
  },

  setCurrentUser: (userId: string): void => {
    // Switching away from another owner restores any active Presentation Mode
    // sandbox first so real local data is never orphaned.
    restoreActivePresentationOnSessionExit(userId);
    // A new sign-in, even as the same account, retires confirmations made for
    // the previous one (remediation audit P1).
    noteSessionChange();
    try {
      const now = new Date().toISOString();
      db.transactionSync(tx => {
        tx.executeSync('DELETE FROM active_session');
        tx.executeSync(
          'INSERT INTO active_session (user_id, access_token, refresh_token, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
          [userId, null, null, now, now],
        );
      });
    } catch (error) {
      console.error('Error setting current user session:', error);
      throw error;
    }
  },

  logout: (): void => {
    restoreActivePresentationOnSessionExit();
    noteSessionChange();
    try {
      db.executeSync('DELETE FROM active_session');
    } catch (error) {
      console.error('Error clearing user session:', error);
      throw error;
    }
  },

  saveSessionTokens: (
    userId: string,
    accessToken: string | null,
    encryptedRefreshToken?: string | null,
  ): void => {
    const now = new Date().toISOString();
    if (encryptedRefreshToken !== undefined) {
      db.executeSync(
        `UPDATE active_session SET access_token = ?, refresh_token = ?, updated_at = ? WHERE user_id = ?`,
        [accessToken, encryptedRefreshToken, now, userId],
      );
    } else {
      db.executeSync(
        `UPDATE active_session SET access_token = ?, updated_at = ? WHERE user_id = ?`,
        [accessToken, now, userId],
      );
    }
  },

  clearSessionTokens: (userId: string): void => {
    const now = new Date().toISOString();
    try {
      db.executeSync(
        `UPDATE active_session SET access_token = NULL, refresh_token = NULL, updated_at = ? WHERE user_id = ?`,
        [now, userId],
      );
    } catch (error) {
      console.error('Error clearing cloud session tokens:', error);
      throw error;
    }
  },

  savePendingCloudCredential: (
    userId: string,
    encryptedCredential: string,
  ): void => {
    const now = new Date().toISOString();
    try {
      db.executeSync(
        `UPDATE active_session
         SET pending_cloud_credential = ?, updated_at = ?
         WHERE user_id = ?`,
        [encryptedCredential, now, userId],
      );
    } catch (error) {
      console.error('Error saving deferred cloud credential:', error);
      throw error;
    }
  },

  clearPendingCloudCredential: (userId: string): void => {
    const now = new Date().toISOString();
    try {
      db.executeSync(
        `UPDATE active_session
         SET pending_cloud_credential = NULL, updated_at = ?
         WHERE user_id = ?`,
        [now, userId],
      );
    } catch (error) {
      console.error('Error clearing deferred cloud credential:', error);
      throw error;
    }
  },

  getActiveSessionToken: (): {
    userId: string | null;
    accessToken: string | null;
    refreshToken: string | null;
    pendingCloudCredential?: string | null;
  } => {
    try {
      const res = db.executeSync(
        `SELECT user_id, access_token, refresh_token, pending_cloud_credential
         FROM active_session LIMIT 1`,
      );
      if (res.rows && res.rows.length > 0) {
        const row = res.rows[0];
        return {
          userId: typeof row.user_id === 'string' ? row.user_id : null,
          accessToken:
            typeof row.access_token === 'string' ? row.access_token : null,
          refreshToken:
            typeof row.refresh_token === 'string' ? row.refresh_token : null,
          pendingCloudCredential:
            typeof row.pending_cloud_credential === 'string'
              ? row.pending_cloud_credential
              : null,
        };
      }
    } catch (e) {
      console.error('Error getting active session token:', e);
    }
    return {
      userId: null,
      accessToken: null,
      refreshToken: null,
      pendingCloudCredential: null,
    };
  },

  markOnboardingComplete: (
    userId: string,
    executor?: DatabaseTransaction,
  ): void => {
    const now = new Date().toISOString();
    try {
      (executor ?? db).executeSync(
        `UPDATE users SET is_new_user = 0, updated_at = ? WHERE id = ?`,
        [now, userId],
      );
    } catch (error) {
      console.error('Error marking onboarding complete:', error);
      throw error;
    }
  },

  markOnboardingPending: (userId: string): void => {
    const now = new Date().toISOString();
    try {
      db.executeSync(
        `UPDATE users SET is_new_user = 1, updated_at = ? WHERE id = ?`,
        [now, userId],
      );
    } catch (error) {
      console.error('Error marking onboarding pending:', error);
      throw error;
    }
  },

  isOnboardingComplete: (userId: string): boolean => {
    try {
      const user = userStore.getUserById(userId);
      return user ? !user.isNewUser : false;
    } catch (error) {
      console.error('Error checking if onboarding complete:', error);
      return false;
    }
  },

  getUserById: (userId: string): User | null => {
    try {
      if (userId === GUEST_USER_ID) {
        return userStore.createGuestUser();
      }
      const result = db.executeSync(`SELECT * FROM users WHERE id = ?`, [
        userId,
      ]);
      if (result.rows && result.rows.length > 0) {
        const row = result.rows[0];
        return mapStoredUser(row);
      }
      return null;
    } catch (error) {
      console.error('Error fetching user by ID:', error);
      return null;
    }
  },

  get24HourFormat: (_userId: string): boolean => {
    // 12-hour format is strictly enforced across the application.
    return false;
  },

  set24HourFormat: (userId: string, _enabled: boolean): void => {
    const now = new Date().toISOString();
    try {
      db.transactionSync(tx => {
        const res = tx.executeSync(
          `UPDATE users SET time_format_24h = 0, updated_at = ? WHERE id = ?`,
          [now, userId],
        );
        if ((res.rowsAffected ?? 0) > 0) {
          enqueueProfileMutation(userId, 'update', tx);
        }
      });
    } catch (error) {
      console.error('Error saving time format setting:', error);
      throw error;
    }
  },

  getWeekStartsMonday: (userId: string): boolean => {
    try {
      const result = db.executeSync(
        `SELECT week_starts_monday FROM users WHERE id = ?`,
        [userId],
      );
      if (result.rows && result.rows.length > 0) {
        return !!result.rows[0].week_starts_monday;
      }
      return false;
    } catch (error) {
      console.error('Error fetching week starts on Monday setting:', error);
      return false;
    }
  },

  setUsername: (
    userId: string,
    username: string,
    executor?: DatabaseTransaction,
  ): void => {
    const clean = username.replace(/\s+/g, ' ').trim();
    if (!clean) return;
    const now = new Date().toISOString();
    const apply = (tx: DatabaseTransaction) => {
      if (userId === GUEST_USER_ID) {
        tx.executeSync(
          `INSERT OR IGNORE INTO users (
             id, username, email, role, is_new_user, time_format_24h,
             week_starts_monday, dark_mode, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [GUEST_USER_ID, clean, null, 'guest', 1, 0, 0, 0, now, now],
        );
      }
      const res = tx.executeSync(
        `UPDATE users SET username = ?, updated_at = ? WHERE id = ?`,
        [clean, now, userId],
      );
      if (userId !== GUEST_USER_ID && (res.rowsAffected ?? 0) > 0) {
        enqueueProfileMutation(userId, 'update', tx);
      }
    };
    try {
      if (executor) apply(executor);
      else db.transactionSync(apply);
    } catch (error) {
      console.error('Error saving username:', error);
      throw error;
    }
  },

  /** Device-local only: chosen photos stay on this phone and are never synced. */
  setAvatarUri: (userId: string, uri: string | null): void => {
    const now = new Date().toISOString();
    try {
      db.executeSync(
        `UPDATE users SET avatar_uri = ?, updated_at = ? WHERE id = ?`,
        [uri, now, userId],
      );
    } catch (error) {
      console.error('Error saving profile photo:', error);
      throw error;
    }
  },

  setWeekStartsMonday: (userId: string, enabled: boolean): void => {
    const now = new Date().toISOString();
    try {
      db.transactionSync(tx => {
        const res = tx.executeSync(
          `UPDATE users SET week_starts_monday = ?, updated_at = ? WHERE id = ?`,
          [enabled ? 1 : 0, now, userId],
        );
        if ((res.rowsAffected ?? 0) > 0) {
          enqueueProfileMutation(userId, 'update', tx);
        }
      });
    } catch (error) {
      console.error('Error saving week starts on Monday setting:', error);
      throw error;
    }
  },

  getDarkModeEnabled: (userId: string): boolean => {
    try {
      const result = db.executeSync(
        `SELECT dark_mode FROM users WHERE id = ?`,
        [userId],
      );
      if (result.rows && result.rows.length > 0) {
        return !!result.rows[0].dark_mode;
      }
      return false;
    } catch (error) {
      console.error('Error fetching dark mode setting:', error);
      return false;
    }
  },

  setDarkModeEnabled: (userId: string, enabled: boolean): void => {
    const now = new Date().toISOString();
    try {
      db.transactionSync(tx => {
        const res = tx.executeSync(
          `UPDATE users SET dark_mode = ?, updated_at = ? WHERE id = ?`,
          [enabled ? 1 : 0, now, userId],
        );
        if ((res.rowsAffected ?? 0) > 0) {
          enqueueProfileMutation(userId, 'update', tx);
        }
      });
    } catch (error) {
      console.error('Error saving dark mode setting:', error);
      throw error;
    }
  },

  // Remember Me: never persist plaintext passwords in SQLite. Sync getters/setters
  // handle enabled + email only; encrypted password storage uses Android Keystore
  // via getRememberMeDecrypted / setRememberMeEncrypted.
  getRememberMe: (): {
    enabled: boolean;
    email: string | null;
    password: string | null;
  } => {
    try {
      const result = db.executeSync('SELECT * FROM remember_me WHERE id = 1');
      if (result.rows && result.rows.length > 0) {
        const row = result.rows[0];
        const isEnabled =
          row.enabled === 1 ||
          row.enabled === true ||
          String(row.enabled) === '1';
        const emailStr =
          typeof row.email === 'string' && row.email.trim().length > 0
            ? row.email.trim()
            : null;
        return {
          enabled: isEnabled,
          email: emailStr,
          password: null,
        };
      }
      return {enabled: false, email: null, password: null};
    } catch (error) {
      console.error('Error fetching Remember Me setting:', error);
      return {enabled: false, email: null, password: null};
    }
  },

  setRememberMe: (
    enabled: boolean,
    email: string | null = null,
    _password: string | null = null,
  ): void => {
    const now = new Date().toISOString();
    try {
      db.executeSync(
        `INSERT OR REPLACE INTO remember_me (id, enabled, email, password, updated_at) VALUES (1, ?, ?, NULL, ?)`,
        [enabled ? 1 : 0, enabled ? email : null, now],
      );
    } catch (error) {
      console.error('Error saving Remember Me setting:', error);
      throw error;
    }
  },

  getRememberMeDecrypted: async (): Promise<{
    enabled: boolean;
    email: string | null;
    password: string | null;
  }> => {
    try {
      const result = db.executeSync('SELECT * FROM remember_me WHERE id = 1');
      if (!result.rows || result.rows.length === 0) {
        return {enabled: false, email: null, password: null};
      }
      const row = result.rows[0];
      const isEnabled =
        row.enabled === 1 ||
        row.enabled === true ||
        String(row.enabled) === '1';
      const emailStr =
        typeof row.email === 'string' && row.email.trim().length > 0
          ? row.email.trim()
          : null;
      if (!isEnabled) {
        return {enabled: false, email: null, password: null};
      }
      const rawPassword =
        typeof row.password === 'string' && row.password.length > 0
          ? row.password
          : null;
      if (!rawPassword) {
        return {enabled: true, email: emailStr, password: null};
      }
      const ENC_PREFIX = 'ks_v1:';
      if (rawPassword.startsWith(ENC_PREFIX)) {
        try {
          const decrypted = await secureKeystore.decryptString(
            rawPassword.slice(ENC_PREFIX.length),
          );
          return {enabled: true, email: emailStr, password: decrypted};
        } catch {
          return {enabled: true, email: emailStr, password: null};
        }
      }
      // Legacy plaintext password row: immediately migrate to encrypted or scrub.
      // Only update if the row still matches this exact plaintext password so a
      // concurrent login or Remember Me disable is never overwritten.
      const now = new Date().toISOString();
      try {
        const encrypted = await secureKeystore.encryptString(rawPassword);
        db.executeSync(
          `UPDATE remember_me SET password = ?, updated_at = ? WHERE id = 1 AND enabled = 1 AND password = ?`,
          [`${ENC_PREFIX}${encrypted}`, now, rawPassword],
        );
        return {enabled: true, email: emailStr, password: rawPassword};
      } catch {
        db.executeSync(
          `UPDATE remember_me SET password = NULL, updated_at = ? WHERE id = 1 AND enabled = 1 AND password = ?`,
          [now, rawPassword],
        );
        return {enabled: true, email: emailStr, password: null};
      }
    } catch (error) {
      console.error('Error fetching Remember Me setting:', error);
      return {enabled: false, email: null, password: null};
    }
  },

  setRememberMeEncrypted: async (
    enabled: boolean,
    email: string | null = null,
    password: string | null = null,
  ): Promise<void> => {
    const now = new Date().toISOString();
    let storedPassword: string | null = null;
    if (enabled && password) {
      try {
        const encrypted = await secureKeystore.encryptString(password);
        storedPassword = `ks_v1:${encrypted}`;
      } catch (err) {
        console.warn(
          '[userStore] Keystore unavailable for Remember Me password; storing email only:',
          err,
        );
        storedPassword = null;
      }
    }
    try {
      db.executeSync(
        `INSERT OR REPLACE INTO remember_me (id, enabled, email, password, updated_at) VALUES (1, ?, ?, ?, ?)`,
        [enabled ? 1 : 0, enabled ? email : null, storedPassword, now],
      );
    } catch (error) {
      console.error('Error saving Remember Me setting:', error);
      throw error;
    }
  },

  linkCloudAccount: (
    userId: string,
    cloudAccountId: string,
    role: string,
  ): void => {
    const now = new Date().toISOString();
    try {
      db.executeSync(
        `UPDATE users
         SET cloud_account_id = ?, cloud_linked = 1, cloud_linked_at = ?, role = ?, updated_at = ?
         WHERE id = ?`,
        [cloudAccountId, now, role, now, userId],
      );
    } catch (error) {
      console.error('Error linking cloud account:', error);
      throw error;
    }
  },

  updateUserRole: (userId: string, role: string): void => {
    const now = new Date().toISOString();
    try {
      db.executeSync(`UPDATE users SET role = ?, updated_at = ? WHERE id = ?`, [
        role,
        now,
        userId,
      ]);
    } catch (error) {
      console.error('Error updating user role:', error);
    }
  },
};
