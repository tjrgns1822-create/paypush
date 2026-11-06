package kr.paylog.collector

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.provider.Settings
import org.json.JSONObject

/**
 * 수집이 멈췄는지 확인한다.
 * - 폰: 6시간마다 알림 접근 권한을 보고, 꺼져 있으면 경고 알림을 띄운다.
 * - 시트: 같은 때 Apps Script에 '살아 있음' 신호를 보낸다. 신호가 끊기면 Apps Script가 Gmail로 알린다.
 */
object Health {
    private const val CHANNEL = "health"
    private const val WARN_ID = 7001

    fun listenerEnabled(context: Context): Boolean =
        Settings.Secure.getString(context.contentResolver, "enabled_notification_listeners")
            ?.contains(context.packageName) == true

    /** 6시간마다 도는 작업에서 부른다. */
    fun check(context: Context) {
        val nm = context.getSystemService(NotificationManager::class.java)
        if (listenerEnabled(context)) nm.cancel(WARN_ID) else warn(context)
        sendHeartbeat(context)
    }

    private fun warn(context: Context) {
        if (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) return
        val nm = context.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL, "수집 상태 경고", NotificationManager.IMPORTANCE_HIGH)
        )
        val open = PendingIntent.getActivity(
            context, 0,
            Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE,
        )
        nm.notify(
            WARN_ID,
            Notification.Builder(context, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_notify_error)
                .setContentTitle("결제 알림 수집이 멈췄어요")
                .setContentText("알림 접근 권한이 꺼져 있습니다. 눌러서 다시 켜 주세요.")
                .setContentIntent(open)
                .setAutoCancel(true)
                .build()
        )
    }

    /** 시트로 '살아 있음' 신호. 실패해도 다음 주기에 다시 보내니 따로 재시도하지 않는다. */
    private fun sendHeartbeat(context: Context) {
        val prefs = Prefs(context)
        if (!Uploader.isAllowed(prefs.webAppUrl)) return
        val info = context.packageManager.getPackageInfo(context.packageName, 0)
        val heartbeat = JSONObject()
            .put("version", info.versionName)
            .put("listenerOn", listenerEnabled(context))
            .put("lastEventAt", prefs.lastEventAt)
            .put("pending", PendingStore.get(context).count())
        try {
            Uploader.post(prefs.webAppUrl, JSONObject().put("token", prefs.token).put("heartbeat", heartbeat).toString())
        } catch (_: Exception) {
        }
    }
}
