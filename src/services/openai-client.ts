/**
 * OpenAI API 客户端
 */

import { classifyError, withRetry } from '../utils/retry.js';
import { createCancellationError } from '../utils/cancellation.js';
import {
  createApiResponseError,
  isOptionalRequestParameterUnsupportedError,
} from '../utils/error-handler.js';
import { assertRemoteApiBaseUrl, normalizeApiBaseUrl } from '../utils/api-url.js';
import { setupLogger } from '../utils/logger.js';
import type { ChatOptions, TranslatorConfig } from '../types/index.js';

type ThinkingDisableMode = 'deepseek' | 'openrouter' | 'openai-compatible';
const logger = setupLogger('openai-client');

/**
 * OpenAI API 客户端
 */
export class OpenAIClient {
  private baseUrl: string;
  private apiKey: string;
  private model: string;
  private providerType: string;
  private readonly opencodeSessionId = `youtube-subtitle-${crypto.randomUUID()}`;

  constructor(config: TranslatorConfig) {
    assertRemoteApiBaseUrl(config.openaiBaseUrl);
    this.baseUrl = normalizeApiBaseUrl(config.openaiBaseUrl, config.providerType);
    this.apiKey = config.openaiApiKey;
    this.model = config.model;
    this.providerType = config.providerType || 'custom';
  }

  private getHostname(): string {
    try {
      return new URL(this.baseUrl).hostname.toLowerCase();
    } catch {
      return this.baseUrl.toLowerCase();
    }
  }

  private getPathParts(): Set<string> {
    try {
      return new Set(
        new URL(this.baseUrl).pathname
          .split('/')
          .map(part => part.trim().toLowerCase())
          .filter(Boolean)
      );
    } catch {
      return new Set(
        this.baseUrl
          .toLowerCase()
          .split(/[/?#]+/)
          .map(part => part.trim())
          .filter(Boolean)
      );
    }
  }

  private getParsedHostname(): string | null {
    try {
      return new URL(this.baseUrl).hostname.toLowerCase();
    } catch {
      return null;
    }
  }

  /**
   * OpenCode Go 用 x-opencode-session 做路由和缓存。
   * 仅按精确域名 opencode.ai（及其子域）判断，避免改地址后误向第三方发送自定义头。
   */
  private isOpenCodeEndpoint(): boolean {
    const hostname = this.getParsedHostname();
    if (hostname) {
      return hostname === 'opencode.ai' || hostname.endsWith('.opencode.ai');
    }
    return this.providerType === 'opencode';
  }

  /**
   * 初次请求选择一种关闭思考模式的参数格式。
   * URL 识别优先于存储的 providerType，避免代理地址与旧配置不一致时发送错误格式。
   */
  private getThinkingDisableMode(): ThinkingDisableMode {
    const isOpenRouter = this.getHostname().endsWith('openrouter.ai')
      || this.getPathParts().has('openrouter');
    if (isOpenRouter || this.providerType === 'openrouter') {
      return 'openrouter';
    }

    if (this.getHostname().endsWith('deepseek.com') || this.providerType === 'deepseek') {
      return 'deepseek';
    }

    return 'openai-compatible';
  }

  private isThinkingCompatibilityError(
    error: Error,
    mode: ThinkingDisableMode
  ): boolean {
    const parameterName = mode === 'deepseek'
      ? 'thinking'
      : mode === 'openrouter'
        ? 'reasoning'
        : 'reasoning_effort';

    return isOptionalRequestParameterUnsupportedError(error, parameterName);
  }

  private removeThinkingDisableParameter(
    body: Record<string, unknown>,
    mode: ThinkingDisableMode
  ): void {
    if (mode === 'deepseek') {
      delete body.thinking;
    } else if (mode === 'openrouter') {
      delete body.reasoning;
    } else {
      delete body.reasoning_effort;
    }
  }

  /**
   * 调用 Chat API（带自动重试）
   */
  async callChat(
    systemPrompt: string,
    userPrompt: string,
    options: ChatOptions = {}
  ): Promise<string> {
    const {
      temperature = 0.7,
      timeout = 80000,
      signal: externalSignal,
      responseFormat,
    } = options;

    const url = `${this.baseUrl}/chat/completions`;
    const body: Record<string, unknown> = {
      model: this.model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature,
    };

    if (responseFormat) {
      body.response_format = responseFormat;
    }

    const thinkingDisableMode = this.getThinkingDisableMode();
    if (thinkingDisableMode === 'deepseek') {
      body.thinking = { type: 'disabled' };
    }

    if (thinkingDisableMode === 'openrouter') {
      body.reasoning = { effort: 'none' };
    }

    if (thinkingDisableMode === 'openai-compatible') {
      body.reasoning_effort = 'none';
    }
    const thinkingParameter = thinkingDisableMode === 'deepseek'
      ? 'thinking.type=disabled'
      : thinkingDisableMode === 'openrouter'
        ? 'reasoning.effort=none'
        : 'reasoning_effort=none';

    // 使用 withRetry 包装 API 调用，自动重试 2 次
    return withRetry(
      async () => {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeout);

        // 监听外部 signal，如果外部取消则 abort
        const externalAbortHandler = (): void => controller.abort();
        externalSignal?.addEventListener('abort', externalAbortHandler);

        try {
          const headers: Record<string, string> = {
            'Content-Type': 'application/json',
          };
          if (this.apiKey) {
            headers.Authorization = `Bearer ${this.apiKey}`;
          }
          if (this.isOpenCodeEndpoint()) {
            // 浏览器禁止改写 User-Agent，只能发送网关要求的会话头。
            headers['x-opencode-session'] = this.opencodeSessionId;
          }

          const sendRequest = async (): Promise<string> => {
            const response = await fetch(url, {
              method: 'POST',
              headers,
              body: JSON.stringify(body),
              signal: controller.signal,
            });

            if (!response.ok) {
              throw await createApiResponseError(response);
            }

            const data = await response.json() as {
              choices?: Array<{ message?: { content?: string } }>;
              usage?: { completion_tokens_details?: { reasoning_tokens?: number } };
            };

            const content = data.choices?.[0]?.message?.content;
            if (!content) {
              throw new Error('API 返回内容为空');
            }

            const disableParameterPresent = thinkingDisableMode === 'deepseek'
              ? 'thinking' in body
              : thinkingDisableMode === 'openrouter'
                ? 'reasoning' in body
                : 'reasoning_effort' in body;
            const reasoningTokens = data.usage?.completion_tokens_details?.reasoning_tokens;
            logger.info(`思考模式 (${this.model}): ${disableParameterPresent
              ? `已请求关闭 (${thinkingParameter})，请求成功`
              : `关闭参数不受支持，已按服务端默认模式重试`
            }；${reasoningTokens === undefined
              ? '未返回推理 token 用量，实际状态未知'
              : `响应报告推理 token=${reasoningTokens}${reasoningTokens > 0 ? '，本次仍有推理' : ''}`}`);

            return content;
          };

          try {
            return await sendRequest();
          } catch (error) {
            if (
              error instanceof Error &&
              this.isThinkingCompatibilityError(error, thinkingDisableMode)
            ) {
              this.removeThinkingDisableParameter(body, thinkingDisableMode);
              return sendRequest();
            }
            throw error;
          }
        } catch (error) {
          if (error instanceof Error && error.name === 'AbortError') {
            // 区分是超时还是外部取消
            if (externalSignal?.aborted) {
              throw createCancellationError('翻译已取消');
            }
            throw new Error('请求超时');
          }
          throw error instanceof Error ? error : new Error(`API 调用失败: ${error}`);
        } finally {
          clearTimeout(timeoutId);
          externalSignal?.removeEventListener('abort', externalAbortHandler);
        }
      },
      {
        maxRetries: 1,
        delays: [1000, 2000],
        operationName: `OpenAI API (${this.model})`,
        shouldRetry: (error) => classifyError(error) === 'retryable',
        signal: externalSignal,
      }
    );
  }
}
