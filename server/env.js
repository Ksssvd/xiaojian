// 只有直接运行网页版（node server/index.js）时才读当前文件夹的 .env。
// Mac 应用的设置都在自己的数据目录里；从终端打开时读到项目里的开发配置，会用错密钥、花错钱。
// 单独一个文件、放在 index.js 第一行引入：别的模块一加载就要用这些设置。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), 'index.js');
if (process.argv[1] && path.resolve(process.argv[1]) === entry) dotenv.config({ quiet: true });
