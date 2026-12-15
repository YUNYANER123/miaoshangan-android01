/* eslint-disable */
/**
 * apply-patch.cjs
 * ----------------
 * Runs in CI AFTER `npx cap sync android`. The Capacitor android platform is
 * regenerated from scratch on every build, so our native widget code cannot
 * live inside `android/`. Instead it lives in `native-widgets/app/...` and this
 * script injects it into the generated project:
 *   1. copy Java sources  -> android/app/src/main/java/...
 *   2. copy res (drawable/layout/values/xml) -> android/app/src/main/res/...
 *   3. register the KaoyanBridge plugin in MainActivity
 *   4. declare the 7 AppWidgetProviders + the interaction receiver in the manifest
 *
 * Idempotent: safe to run more than once.
 */
const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();
const SRC = path.join(ROOT, 'native-widgets', 'app');
const ANDROID = path.join(ROOT, 'android');
const JAVA_DST = path.join(ANDROID, 'app', 'src', 'main', 'java');
const RES_DST = path.join(ANDROID, 'app', 'src', 'main', 'res');

function log(m) { console.log('[widget-patch] ' + m); }

function copyDir(src, dst, skip) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) {
      copyDir(s, d, skip);
    } else {
      if (skip && skip(ent.name)) { log('  skip ' + ent.name); continue; }
      fs.copyFileSync(s, d);
      log('  -> ' + path.relative(ROOT, d));
    }
  }
}

// ---- 1 & 2: copy sources ----
log('copying native widget sources into android/');
copyDir(path.join(SRC, 'src', 'main', 'java'), JAVA_DST, (n) => false);
copyDir(path.join(SRC, 'src', 'main', 'res'), RES_DST, (n) => n === 'styles.xml');

// ---- 3: MainActivity ----
const mainAct = path.join(JAVA_DST, 'com', 'kaoyan28', 'miao', 'MainActivity.java');
if (fs.existsSync(mainAct)) {
  let m = fs.readFileSync(mainAct, 'utf8');
  if (!m.includes('KaoyanBridge')) {
    if (!m.includes('import android.os.Bundle;')) {
      m = m.replace(/(package com\.kaoyan28\.miao;)/, '$1\nimport android.os.Bundle;');
    }
    m = m.replace(
      /(package com\.kaoyan28\.miao;)/,
      '$1\nimport com.kaoyan28.miao.widgets.KaoyanBridge;'
    );
    if (m.includes('super.onCreate')) {
      m = m.replace(
        'super.onCreate(savedInstanceState);',
        'registerPlugin(KaoyanBridge.class);\n        super.onCreate(savedInstanceState);'
      );
    } else {
      m = m.replace(
        /(public class MainActivity extends BridgeActivity \{)/,
        '$1\n\n    @Override\n    public void onCreate(Bundle savedInstanceState) {\n        registerPlugin(KaoyanBridge.class);\n        super.onCreate(savedInstanceState);\n    }'
      );
    }
    // 强制 WebView 100% 缩放并适配宽度，避免部分机型（如 VIVO）因系统字体 / 显示大小放大
    // 导致页面被放大、右侧溢出屏幕。浏览器（Chrome）通常不继承这套 OEM 缩放，故网页版正常。
    if (!m.includes('setTextZoom(100)')) {
      m = m.replace(
        'super.onCreate(savedInstanceState);',
        'super.onCreate(savedInstanceState);\n' +
        '        try {\n' +
        '          android.webkit.WebView wv = (getBridge() != null) ? getBridge().getWebView() : null;\n' +
        '          if (wv != null) {\n' +
        '            android.webkit.WebSettings ws = wv.getSettings();\n' +
        '            ws.setTextZoom(100);\n' +
        '            ws.setUseWideViewPort(true);\n' +
        '            ws.setLoadWithOverviewMode(true);\n' +
        '            ws.setSupportZoom(false);\n' +
        '            ws.setBuiltInZoomControls(false);\n' +
        '            ws.setDisplayZoomControls(false);\n' +
        // v1.53r⑦：不再注册 addJavascriptInterface。它在 super.onCreate() 之后执行，
        // 而 Capacitor 那时已 loadUrl，注入对象要等页面 reload 才可见 → 页面里恒为 undefined。
        // 主存档改走 KaoyanBridge 插件的 getStore/putStore；避免两个通道并发写同一文件互相截断。
        '          }\n' +
        '        } catch (Exception ignore) {}'
      );
    }
    fs.writeFileSync(mainAct, m);
    log('patched MainActivity.java (registered KaoyanBridge + WebView zoom-fit)');
  } else {
    log('MainActivity.java already patched');
  }
} else {
  log('WARN: MainActivity.java not found at ' + mainAct);
}

// ---- 3b: 桌面组件 🐱 跳对应页 ----
// 由 WidgetRender.openApp(ctx, page) 通过启动 Intent 的 "page" extra 传入目标页。
// 冷启动：onCreate 读 extra 存到静态变量，网页启动后通过 KaoyanBridge.getLaunchPage() 取出跳转；
// 热启动（App 已在后台）：onNewIntent 读 extra 并直接 evaluateJavascript 跳转。
if (fs.existsSync(mainAct)) {
  let m = fs.readFileSync(mainAct, 'utf8');
  if (!m.includes('sLaunchPage')) {
    // 静态字段（启动页面）+ 取用即清空
    m = m.replace(
      /(public class MainActivity extends BridgeActivity \{)/,
      '$1\n\n' +
      '    // 桌面组件点 🐱 的跳转目标页（WidgetRender.openApp 经 Intent extra 传入，onNewIntent 可更新）\n' +
      '    public static String sLaunchPage = "";\n\n' +
      '    public static String consumeLaunchPage() { String p = sLaunchPage; sLaunchPage = ""; return p; }'
    );
    // onCreate 里读取启动 extra（冷启动路径）
    m = m.replace(
      'registerPlugin(KaoyanBridge.class);',
      'registerPlugin(KaoyanBridge.class);\n' +
      '        { String lp = getIntent() != null ? getIntent().getStringExtra("page") : null; if (lp != null && !lp.isEmpty()) sLaunchPage = lp; }'
    );
    // 注入 onNewIntent（热启动）+ forwardLaunchPage（直接执行 JS 跳转）
    const methods =
      '\n' +
      '    @Override\n' +
      '    public void onNewIntent(android.content.Intent intent) {\n' +
      '        super.onNewIntent(intent);\n' +
      '        String p = intent.getStringExtra("page");\n' +
      '        if (p != null && !p.isEmpty()) { sLaunchPage = p; forwardLaunchPage(); sLaunchPage = ""; }\n' +
      '    }\n' +
      '    private void forwardLaunchPage() {\n' +
      '        try {\n' +
      '            android.webkit.WebView wv = (getBridge() != null) ? getBridge().getWebView() : null;\n' +
      '            if (wv != null && !sLaunchPage.isEmpty()) {\n' +
      '                final String p = sLaunchPage;\n' +
      '                wv.post(() -> wv.evaluateJavascript("window.__goPage && window.__goPage(\'" + p + "\')", null));\n' +
      '            }\n' +
      '        } catch (Exception ignore) {}\n' +
      '    }\n';
    const ci = m.lastIndexOf('}');
    m = m.slice(0, ci) + methods + m.slice(ci);
    fs.writeFileSync(mainAct, m);
    log('patched MainActivity.java (🐱 跳对应页：冷启动 getLaunchPage / 热启动 onNewIntent)');
  } else {
    log('MainActivity.java already patched for 🐱 page jump');
  }
}

// ---- 3c: 主存档原生持久化（v1.53r⑧） ----
// 不再依赖 Capacitor 插件 / addJavascriptInterface（前两版在这两条通道上连续失效）。
// Activity 起一个 StoreKeeper，用 WebView.evaluateJavascript 主动把 localStorage
// 备份到 getFilesDir()/kaoyan_store.json；冷启动时若原生文件较新就注入回页面并
// 调用 window.__kaoyanRestore() 重绘。onPause/onStop 再立刻 flush 一次防进程被杀。
if (fs.existsSync(mainAct)) {
  let m = fs.readFileSync(mainAct, 'utf8');
  if (!m.includes('mStoreKeeper')) {
    m = m.replace(
      /(public class MainActivity extends BridgeActivity \{)/,
      '$1\n    private com.kaoyan28.miao.widgets.StoreKeeper mStoreKeeper;'
    );
    m = m.replace(
      'super.onCreate(savedInstanceState);',
      'super.onCreate(savedInstanceState);\n' +
      '        try {\n' +
      // r⑨：不再用 getBridge().getWebView()（它可能长期为 null，导致 r⑧ 的 StoreKeeper 根本没启动）。
      // 改为遍历 Activity 的 View 树直接找 WebView，完全不依赖 Capacitor API。
      '            final android.os.Handler __skH = new android.os.Handler(android.os.Looper.getMainLooper());\n' +
      '            __skH.post(new Runnable() {\n' +
      '                int tries = 0;\n' +
      '                @Override public void run() {\n' +
      '                    try {\n' +
      '                        android.webkit.WebView __skWv = findWebView(getWindow().getDecorView());\n' +
      '                        if (__skWv != null) {\n' +
      '                            mStoreKeeper = new com.kaoyan28.miao.widgets.StoreKeeper(MainActivity.this, __skWv);\n' +
      '                            mStoreKeeper.start();\n' +
      '                        } else if (++tries < 30) { __skH.postDelayed(this, 300); }\n' +
      '                    } catch (Exception ignore) {}\n' +
      '                }\n' +
      '            });\n' +
      '        } catch (Exception ignore) {}'
    );
    // BridgeActivity 的 onPause/onStop 是 public，覆盖时不能降级为 protected
    // （run#77 曾因此编译失败：attempting to assign weaker access privileges; was public）
    const skMethods =
      '\n' +
      '    /** 遍历 View 树找 WebView：不依赖 Capacitor 的 getBridge()，避免拿不到 WebView 时永久跳过 */\n' +
      '    private android.webkit.WebView findWebView(android.view.View v) {\n' +
      '        if (v instanceof android.webkit.WebView) return (android.webkit.WebView) v;\n' +
      '        if (v instanceof android.view.ViewGroup) {\n' +
      '            android.view.ViewGroup g = (android.view.ViewGroup) v;\n' +
      '            for (int i = 0; i < g.getChildCount(); i++) {\n' +
      '                android.webkit.WebView w = findWebView(g.getChildAt(i));\n' +
      '                if (w != null) return w;\n' +
      '            }\n' +
      '        }\n' +
      '        return null;\n' +
      '    }\n' +
      '\n' +
      '    @Override\n' +
      '    public void onPause() {\n' +
      '        try { if (mStoreKeeper != null) mStoreKeeper.flush(); } catch (Exception ignore) {}\n' +
      '        super.onPause();\n' +
      '    }\n' +
      '    @Override\n' +
      '    public void onStop() {\n' +
      '        try { if (mStoreKeeper != null) mStoreKeeper.flush(); } catch (Exception ignore) {}\n' +
      '        super.onStop();\n' +
      '    }\n';
    const ci2 = m.lastIndexOf('}');
    m = m.slice(0, ci2) + skMethods + m.slice(ci2);
    fs.writeFileSync(mainAct, m);
    log('patched MainActivity.java (StoreKeeper: native localStorage backup/restore + onPause/onStop flush)');
  } else {
    log('MainActivity.java already patched for StoreKeeper');
  }
}

// ---- 3d: 硬件返回键页面内返回 ----
// r⑮：之前远端 apply-patch 里这段丢失，导致 Capacitor 默认直接 finish()，
// 计划-打印等二级页面按返回键直接回手机桌面。恢复为：先问 window.__onHwBack()，
// 只有根页面且无弹窗（返回 'exit'）才真正退出。
if (fs.existsSync(mainAct)) {
  let m = fs.readFileSync(mainAct, 'utf8');
  if (!m.includes('onBackPressed')) {
    const backMethod =
      '\n' +
      '    @Override\n' +
      '    public void onBackPressed() {\n' +
      '        android.webkit.WebView wv = null;\n' +
      '        try { if (getBridge() != null) wv = getBridge().getWebView(); } catch (Exception ignore) {}\n' +
      '        if (wv == null) {\n' +
      '            try { wv = findWebView(getWindow().getDecorView().getRootView()); } catch (Exception ignore) {}\n' +
      '        }\n' +
      '        if (wv != null) {\n' +
      '            wv.evaluateJavascript("window.__onHwBack ? window.__onHwBack() : \\"exit\\"", value -> {\n' +
      '                if (value == null || value.contains("exit")) { MainActivity.this.realBack(); }\n' +
      '            });\n' +
      '        } else {\n' +
      '            super.onBackPressed();\n' +
      '        }\n' +
      '    }\n' +
      '    public void realBack() { super.onBackPressed(); }\n';
    const ci3 = m.lastIndexOf('}');
    m = m.slice(0, ci3) + backMethod + m.slice(ci3);
    fs.writeFileSync(mainAct, m);
    log('patched MainActivity.java (硬件返回键 → JS window.__onHwBack)');
  } else {
    log('MainActivity.java already patched for onBackPressed');
  }
}

// ---- 4: AndroidManifest ----
const mf = path.join(ANDROID, 'app', 'src', 'main', 'AndroidManifest.xml');
if (fs.existsSync(mf)) {
  let x = fs.readFileSync(mf, 'utf8');
  // v1.53p（r⑪ 恢复）：计划图片保存到系统相册——Android 9 及以下才需要写外部存储权限（10+ 走 MediaStore 无需权限）。
  // 必须在 WidgetActionReceiver 守卫之外注入：老工程早已注入过 receiver，守卫内会跳过。
  if (!x.includes('WRITE_EXTERNAL_STORAGE')) {
    x = x.replace(
      '<application',
      '<uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="28" />\n\n    <application'
    );
  }
  if (!x.includes('WidgetActionReceiver')) {
    if (!x.includes('RECEIVE_BOOT_COMPLETED')) {
      x = x.replace(
        '<application',
        '<uses-permission android:name="android.permission.RECEIVE_BOOT_COMPLETED" />\n\n    <application'
      );
    }
    const widgets = [
      ['PlanWidget', 'widget_plan', '今日计划'],
      ['LifeWidget', 'widget_life', '生活记录'],
      ['WordsWidget', 'widget_words', '背单词'],
      ['SpellWidget', 'widget_spell', '随机拼写'],
      ['MathWidget', 'widget_math', '数学今日题'],
      ['MajorPointsWidget', 'widget_major_points', '专业课知识点'],
      ['MajorQuizWidget', 'widget_major_quiz', '专业课题目'],
      // v1.53m③/r㉒：倒数日组件（1 个 2×2 / 2 个 4×2 / 4 个 4×3）；8 项组件已按用户要求移除
      ['Countdown1Widget', 'widget_cd1', '倒数日（1 个）'],
      ['Countdown2Widget', 'widget_cd2', '倒数日（2 个）'],
      ['Countdown4Widget', 'widget_cd4', '倒数日（4 个）'],
    ];
    let block = '\n        <!-- 喵上岸 桌面小组件 -->\n';
    block +=
      '        <receiver android:name="com.kaoyan28.miao.widgets.WidgetActionReceiver" android:exported="false">\n' +
      '            <intent-filter>\n' +
      '                <action android:name="com.kaoyan28.miao.ACTION_WIDGET_DO" />\n' +
      '                <action android:name="com.kaoyan28.miao.ACTION_REFRESH" />\n' +
      '                <action android:name="android.intent.action.BOOT_COMPLETED" />\n' +
      '            </intent-filter>\n' +
      '        </receiver>\n';
    for (const [cls, res, label] of widgets) {
      block +=
        '        <receiver android:name="com.kaoyan28.miao.widgets.' + cls + '" android:label="' + label + '" android:exported="true">\n' +
        '            <intent-filter>\n' +
        '                <action android:name="android.appwidget.action.APPWIDGET_UPDATE" />\n' +
        '            </intent-filter>\n' +
        '            <meta-data android:name="android.appwidget.provider" android:resource="@xml/' + res + '" />\n' +
        '        </receiver>\n';
    }
    x = x.replace('</application>', block + '    </application>');
    fs.writeFileSync(mf, x);
    log('patched AndroidManifest.xml (added widget receivers)');
  } else {
    log('AndroidManifest.xml already patched');
  }

  // ---- 4a: 幂等补齐所有组件 receiver（r⑲：历史版本曾漏掉倒数日 1/2/4 的注册）----
  // 即使 manifest 里已经有 WidgetActionReceiver，也逐个检查 10 个 AppWidgetProvider，
  // 缺哪个补哪个；r㉒ 同时清掉旧的 8 项组件注册，避免桌面仍能看到它。
  {
    let y = fs.readFileSync(mf, 'utf8');
    y = y.replace(/<receiver[^>]*Countdown8Widget[\s\S]*?<\/receiver>\s*/g, '');
    fs.writeFileSync(mf, y);
    const allWidgets = [
      ['PlanWidget', 'widget_plan', '今日计划'],
      ['LifeWidget', 'widget_life', '生活记录'],
      ['WordsWidget', 'widget_words', '背单词'],
      ['SpellWidget', 'widget_spell', '随机拼写'],
      ['MathWidget', 'widget_math', '数学今日题'],
      ['MajorPointsWidget', 'widget_major_points', '专业课知识点'],
      ['MajorQuizWidget', 'widget_major_quiz', '专业课题目'],
      ['Countdown1Widget', 'widget_cd1', '倒数日（1 个）'],
      ['Countdown2Widget', 'widget_cd2', '倒数日（2 个）'],
      ['Countdown4Widget', 'widget_cd4', '倒数日（4 个）'],
    ];
    let added = 0;
    for (const [cls, res, label] of allWidgets) {
      if (y.includes('com.kaoyan28.miao.widgets.' + cls)) continue;
      const block =
        '        <receiver android:name="com.kaoyan28.miao.widgets.' + cls + '" android:label="' + label + '" android:exported="true">\n' +
        '            <intent-filter>\n' +
        '                <action android:name="android.appwidget.action.APPWIDGET_UPDATE" />\n' +
        '            </intent-filter>\n' +
        '            <meta-data android:name="android.appwidget.provider" android:resource="@xml/' + res + '" />\n' +
        '        </receiver>\n';
      y = y.replace('</application>', block + '    </application>');
      added++;
    }
    if (added) { fs.writeFileSync(mf, y); log('patched AndroidManifest.xml (added ' + added + ' missing widget receivers)'); }
    else log('AndroidManifest.xml already has all widget receivers');
  }

  // ---- 4b: RemoteViewsService（ListView 型组件的取数服务）----
  let s = fs.readFileSync(mf, 'utf8');
  if (!s.includes('PlanListWidgetService')) {
    const svcBlock =
      '        <!-- 列表型组件的 RemoteViewsService（只有集合视图能滚动） -->\n' +
      '        <service android:name="com.kaoyan28.miao.widgets.PlanListWidgetService"\n' +
      '            android:permission="android.permission.BIND_REMOTEVIEWS"\n' +
      '            android:exported="true" />\n' +
      '        <service android:name="com.kaoyan28.miao.widgets.MathListWidgetService"\n' +
      '            android:permission="android.permission.BIND_REMOTEVIEWS"\n' +
      '            android:exported="true" />\n' +
      '        <service android:name="com.kaoyan28.miao.widgets.SpellListWidgetService"\n' +
      '            android:permission="android.permission.BIND_REMOTEVIEWS"\n' +
      '            android:exported="true" />\n';
    
    s = s.replace('</application>', svcBlock + '    </application>');
    fs.writeFileSync(mf, s);
    log('patched AndroidManifest.xml (added RemoteViewsService)');
  } else {
    log('AndroidManifest.xml already has RemoteViewsService');
  }
} else {
  log('WARN: AndroidManifest.xml not found at ' + mf);
}

log('done.');
