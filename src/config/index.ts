import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { APP_VERSION } from '../version';
import { keyManager } from '../lib/key-manager';

// Load environment variables quietly
dotenv.config({ quiet: true });

export interface DatabaseConfig {
  type: 'postgresql' | 'mysql' | 'mongodb' | 'sqlite';
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  database: string;
  ssl?: boolean;
  backupOptions?: {
    compression?: 'gzip' | 'zstd' | 'none'; // gzip or zstd algorithm to compress backupfile, backup.sql -> z.gz, etc..
    parallel?: number; // no of parallel threads can be used to complete backup work simultaneously
    chunkSize?: number; // Size of each piece (chunk) processed at a time
  }
}

export interface StorageConfig {
  localPath: string;
  tempPath: string;
  retention?: number; // days to keep backups
  maxBackupSize?: string; 
}

export interface LogConfig {
  level: string;
  path: string;
  maxFiles: number;
  maxSize: string;
}

export interface AppConfig {
  env: string;
  version?: string;
  activeProfile?: string;
  database?: DatabaseConfig;
  profiles?: Record<string, DatabaseConfig>;
  storage: StorageConfig;
  logging: LogConfig;
  backup?: {
    defaultType: 'full' | 'incremental' | 'differential';
    defaultCompression: boolean;
    maxParallelBackups: number
  }
}

class ConfigManager {
  private config: AppConfig;
  private configPath: string;

  constructor() {
    const localConfig = './config.json';
    const globalConfig = path.join(os.homedir(), '.db-backup', 'config.json');

    if (process.env.CONFIG_PATH) {
      this.configPath = process.env.CONFIG_PATH;
    } else if (fs.existsSync(localConfig)) {
      this.configPath = localConfig;
    } else {
      this.configPath = globalConfig;
    }

    this.config = this.loadConfig();
    this.ensureDirectories();
  }

  private loadConfig(): AppConfig {
    let customConfig = {};

    if (fs.existsSync(this.configPath)) {
      try {
        const fileContent = fs.readFileSync(this.configPath, 'utf-8');
        customConfig = JSON.parse(fileContent);
        if ((customConfig as any)?.database?.password) {
          try {
            (customConfig as any).database.password = keyManager.decryptSecret(
              (customConfig as any).database.password
            );
          } catch (err) {
            console.warn(`Failed to decrypt database password in ${this.configPath}:`, (err as any)?.message || err);
          }
        }
        if ((customConfig as any)?.profiles && typeof (customConfig as any).profiles === 'object') {
          for (const [name, prof] of Object.entries<any>((customConfig as any).profiles)) {
            if (prof?.password) {
              try {
                prof.password = keyManager.decryptSecret(prof.password);
              } catch (err) {
                console.warn(`Failed to decrypt password for profile "${name}" in ${this.configPath}:`, (err as any)?.message || err);
              }
            }
          }
        }
      } catch (error) {
        console.warn(`Failed to load config from ${this.configPath}:`, error);
      }
    }

    // Application version resolved globally from package.json
    const version = APP_VERSION;

    const defaultConfig: AppConfig = {
      env: process.env.NODE_ENV || 'development',
      version: version,
      storage: {
        localPath: process.env.BACKUP_PATH || path.join(os.homedir(), '.db-backup', 'backups'),
        tempPath: process.env.TEMP_PATH || path.join(os.homedir(), '.db-backup', 'tmp'),
        retention: parseInt(process.env.BACKUP_RETENTION_DAYS || '30'),
        maxBackupSize: process.env.MAX_BACKUP_sIZE || '50GB'
      },
      logging: {
        level: process.env.LOG_LEVEL || 'info',
        path: process.env.LOG_PATH || path.join(os.homedir(), '.db-backup', 'logs'),
        maxFiles: parseInt(process.env.LOG_MAX_FILES || '30'),
        maxSize: process.env.LOG_MAX_SIZE || '20m',
      },
      backup:{
        defaultType: 'full',
        defaultCompression: true,
        maxParallelBackups: parseInt(process.env.MAX_PARALLEL_BACKUPS || '3'),
      }
    };

    // Merge with custom config
    return this.mergeConfig(defaultConfig, customConfig);
  }

  private mergeConfig(defaultConfig: AppConfig, customConfig: any): AppConfig {
    const isDocker = fs.existsSync('/.dockerenv') || process.env.DOCKER_CONTAINER === 'true';
    const mergedStorage = { ...defaultConfig.storage, ...(customConfig.storage || {}) };
    const mergedLogging = { ...defaultConfig.logging, ...(customConfig.logging || {}) };

    if (isDocker) {
      mergedStorage.localPath = process.env.BACKUP_PATH
        ? path.join(process.env.BACKUP_PATH, 'backups')
        : '/app/backups/backups';
      mergedStorage.tempPath = '/app/tmp';
      mergedLogging.path = '/app/logs';
    }

    return {
      ...defaultConfig,
      ...customConfig,
      storage: mergedStorage,
      logging: mergedLogging,
      database: customConfig.database || defaultConfig.database,
    };
  }

  get(key: string): any {
      let result: any = this.config; //  comes from first line of class

      const keys = key.split('.');

      for(const k of keys) {
          result = result?.[k];
      }

    return result;
  }

  getAll(): AppConfig {
    return this.config;
  }

  getDatabase(profileName?: string): DatabaseConfig | undefined {
    if (profileName) {
      return this.config.profiles?.[profileName];
    }
    if (this.config.database) {
      return this.config.database;
    }
    if (this.config.activeProfile && this.config.profiles?.[this.config.activeProfile]) {
      return this.config.profiles[this.config.activeProfile];
    }
    return undefined;
  }

  // called by connect.ts
  setDatabase(config: DatabaseConfig, profileName?: string): void {
    this.config.database = config;
    if (profileName) {
      if (!this.config.profiles) {
        this.config.profiles = {};
      }
      this.config.profiles[profileName] = config;
      this.config.activeProfile = profileName;
    }
    this.saveConfig();
  }

  listProfiles(): { activeProfile?: string; profiles: Record<string, DatabaseConfig> } {
    return {
      activeProfile: this.config.activeProfile,
      profiles: { ...(this.config.profiles || {}) },
    };
  }

  useProfile(profileName: string): DatabaseConfig {
    const target = this.config.profiles?.[profileName];
    if (!target) {
      throw new Error(`Connection profile "${profileName}" not found`);
    }
    this.config.activeProfile = profileName;
    this.config.database = target;
    this.saveConfig();
    return target;
  }

  removeProfile(profileName: string): boolean {
    if (!this.config.profiles || !this.config.profiles[profileName]) {
      return false;
    }
    delete this.config.profiles[profileName];
    if (this.config.activeProfile === profileName) {
      delete this.config.activeProfile;
    }
    this.saveConfig();
    return true;
  }

  setStorage(storage: Partial<StorageConfig>): void {
    this.config.storage = { ...this.config.storage, ...storage };
    this.saveConfig();
  }

  private saveConfig(): void {
    try {
      // Remove version from saved config (it comes from package.json)
      const configToSave = { ...this.config };
      delete (configToSave as any).version;
      if (configToSave.database?.password) {
        configToSave.database = {
          ...configToSave.database,
          password: keyManager.encryptSecret(configToSave.database.password),
        };
      }
      if (configToSave.profiles && typeof configToSave.profiles === 'object') {
        const encryptedProfiles: Record<string, DatabaseConfig> = {};
        for (const [name, prof] of Object.entries(configToSave.profiles)) {
          encryptedProfiles[name] = prof?.password
            ? { ...prof, password: keyManager.encryptSecret(prof.password) }
            : { ...prof };
        }
        configToSave.profiles = encryptedProfiles;
      }

      const configDir = path.dirname(this.configPath);
      if (!fs.existsSync(configDir)) {
        fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
      }

      fs.writeFileSync(this.configPath, JSON.stringify(configToSave, null, 2), { mode: 0o600 });
      this.ensureDirectories();
    } catch (error) {
      console.error('Failed to save configuration:', error);
    }
  }

  ensureDirectories(): void {
    // Ensure required directories exist
    const dirs = [
      this.config.storage.localPath,
      this.config.storage.tempPath,
      this.config.logging.path,
    ];

    dirs.forEach(dir => {
      if (dir && !fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
    });
  }

  updateBackupConfig(options: any): void {
    if (!this.config.backup) {
      this.config.backup = {
        defaultType: 'full',
        defaultCompression: true,
        maxParallelBackups: 3,
      };
    }
    
    Object.assign(this.config.backup, options);
    this.saveConfig();
  }
}

// Singleton instance
export const config = new ConfigManager();
export { env } from './env';
export default config;