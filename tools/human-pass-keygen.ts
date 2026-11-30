/**
 * 產生 App 裡代替人機驗證的通行證用的金鑰（規格 12.49）. 在自己的電腦執行，**不要在雲端或 CI 跑、不要貼到對話**：
 *
 *   npx tsx tools/human-pass-keygen.ts
 *
 * 印出兩行：私鑰貼到 GitHub Secrets 的 STAGING_HUMAN_PASS_SIGNING_KEY（代理用），公鑰貼到 STAGING_HUMAN_PASS_PUBLIC_KEY（同步服務用）.
 * 正式環境要另外產生一組（不要和 staging 共用）. 換金鑰：同步服務的公鑰可以暫時放新舊兩把（逗號分隔），代理換成新的私鑰後再拿掉舊的.
 */
import { generateHumanPassKeys } from "@running-coach/core/human-pass";

const keys = await generateHumanPassKeys();
console.log(`私鑰（Secrets 的 STAGING_HUMAN_PASS_SIGNING_KEY）：\n${keys.signingKey}\n`);
console.log(`公鑰（Secrets 的 STAGING_HUMAN_PASS_PUBLIC_KEY）：\n${keys.publicKey}\n`);
console.log(`金鑰代碼（kid，不是秘密）：${keys.kid}`);
