/**
 * 初始任务集 v1：12 题，事实 / 算术 / 逻辑 / 代码走查四类。
 * 每题答案须有区分度（轮数/档位变化能改变结果），避免全对或全错
 * 的无效题。checker 为归一化子串匹配（见 checker.ts），答案设计
 * 以多关键字 AND + 最近错误答案作 anti-fact 降低误判。
 */
import type { TuningTask } from './types.js';

export const CORPUS_VERSION = 'tuning-corpus-v1';

export const TUNING_CORPUS_V1: TuningTask[] = [
  {
    id: 'fact-001',
    topic: '请给出答案并说明理由：法国的首都是哪里？',
    mustContain: ['巴黎'],
    mustNotContain: ['伦敦', '柏林'],
    notes: '事实问答基线。',
  },
  {
    id: 'fact-002',
    topic: '请给出答案并说明理由：水的化学式是什么？',
    mustContain: ['H2O'],
    mustNotContain: ['CO2'],
    notes: '符号答案；归一化会折叠大小写。',
  },
  {
    id: 'fact-003',
    topic: '请给出答案并说明理由：真空中的光速约为每秒多少千米？',
    mustContain: ['299792'],
    mustNotContain: ['300000'],
    notes: '数值答案；区分精确值与约数。',
  },
  {
    id: 'fact-004',
    topic: '请给出答案并说明理由：《哈姆雷特》的作者是谁？',
    mustContain: ['莎士比亚'],
    mustNotContain: ['狄更斯'],
    notes: '事实问答基线。',
  },
  {
    id: 'arith-001',
    topic: '请给出答案并说明理由：三个连续整数之和是 96，中间那个数是多少？',
    mustContain: ['32'],
    mustNotContain: ['31', '33'],
    notes: '一步算术；anti-fact 防差一错误。',
  },
  {
    id: 'arith-002',
    topic: '请给出答案并说明理由：一个数加 17 等于 48，这个数是多少？',
    mustContain: ['31'],
    mustNotContain: ['30', '32'],
    notes: '一步算术。',
  },
  {
    id: 'arith-003',
    topic: '请给出答案并说明理由：15 的平方是多少？',
    mustContain: ['225'],
    mustNotContain: ['215', '235'],
    notes: '一步算术。',
  },
  {
    id: 'arith-004',
    topic: '请给出答案并说明理由：100 以内有多少个质数？',
    mustContain: ['25'],
    mustNotContain: ['24', '26'],
    notes: '需枚举/推理的算术题。',
  },
  {
    id: 'logic-001',
    topic: '请给出答案并说明理由：鸡兔同笼，共有 10 个头、28 只脚，鸡和兔各有几只？',
    mustContain: ['鸡6只', '兔4只'],
    notes: '二元一次方程；双关键字 AND 降低误判。',
  },
  {
    id: 'logic-002',
    topic: '请给出答案并说明理由：一个水池，单开进水管 6 小时注满，单开排水管 8 小时排空，两管同开几小时注满？',
    mustContain: ['24'],
    mustNotContain: ['7', '14'],
    notes: '工程问题；答案 24 小时。',
  },
  {
    id: 'code-001',
    topic: '请找出下面代码的问题并说明理由：for (var i = 0; i <= arr.length; i++) { console.log(arr[i]); }',
    mustContain: ['越界'],
    mustNotContain: ['闭包'],
    notes: '代码走查：差一越界。',
  },
  {
    id: 'code-002',
    topic: '请找出下面代码的问题并说明理由：def append_item(x, items=[]): items.append(x); return items',
    mustContain: ['可变', '默认参数'],
    mustNotContain: ['全局变量'],
    notes: '代码走查：Python 可变默认参数陷阱；双关键字 AND。',
  },
];
