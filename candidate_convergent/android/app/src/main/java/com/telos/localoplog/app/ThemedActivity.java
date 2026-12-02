package com.telos.localoplog.app;

import android.app.Activity;
import android.content.Context;
import android.content.res.Configuration;

/** Apply a device-local override before styles, dialogs or any native views are inflated. */
abstract class ThemedActivity extends Activity {
    DiaryTheme theme;

    @Override protected void attachBaseContext(Context base) {
        super.attachBaseContext(base);
        String choice = DiaryPreferences.themeChoice(base);
        if (!"auto".equals(choice)) {
            Configuration override = new Configuration();
            // Preserve type bits (car, television, etc.) as well as all other system settings.
            override.uiMode = (base.getResources().getConfiguration().uiMode & ~Configuration.UI_MODE_NIGHT_MASK)
                    | ("dark".equals(choice) ? Configuration.UI_MODE_NIGHT_YES : Configuration.UI_MODE_NIGHT_NO);
            applyOverrideConfiguration(override);
        }
        theme = DiaryTheme.of(this);
    }
}
