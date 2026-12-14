/**
 * Nonoka 统一控制台服务（原日志服务升级版）：
 * 单端口汇聚双 Bot 管理、实时/归档日志、PM2 运维与记忆库备份，并保持 syncMemory 接口兼容。
 *
 * 常用环境变量：
 *   LOG_PORT / LOG_HOST / LOG_TOKEN      控制台监听端口（默认 9615）、地址与登录令牌
 *   AI_API_URL / AI_ADMIN_TOKEN          Nonoka AI 内部 API 地址与令牌（默认本机 9616）
 *   ASSISTANT_API_URL / ASSISTANT_ADMIN_TOKEN  Assistant Bot 内部 API 地址与令牌（默认本机 9617）
 *   ASSISTANT_ROOT                       Assistant Bot 目录（默认 ../nonoka-assistant-bot）
 *   LOG_FILES / ASSISTANT_LOG_FILES      实时 tail 的日志文件（逗号分隔）
 *   LOG_UPDATE_APPS / ASSISTANT_UPDATE_APPS  更新与重启操作的 PM2 应用名
 *   LOG_DB_BACKUP_DAYS / LOG_DB_BACKUP_KEEP  记忆库自动备份周期与保留份数
 */
import { startConsoleServer } from './console/server';

startConsoleServer();
