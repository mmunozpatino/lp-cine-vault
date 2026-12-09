; Instalador y desinstalador de LP Cine Vault 2.0 (NSIS, de un clic y por usuario).
;
; INSTALAR: se abre LP-Cine-Vault-2-Setup.exe, instala sin preguntas y abre la app, que muestra su asistente (electron/setup.cjs).
; ACTUALIZAR: la app corre este mismo instalador con "--updated /S --force-run" y conserva los datos. Electron-builder además corre
;   el desinstalador viejo con "/S ... --updated": en ese camino NUNCA aparece nada ni se borra nada.
; DESINSTALAR: desde Windows (Aplicaciones) o desde Ajustes. Antes de frenar o borrar cualquier cosa se abre la ventana de la
;   app ("LP Cine Vault 2.0.exe --uninstall"), que pregunta qué quitar. Si se cancela (código de salida distinto de 0), se aborta sin
;   haber tocado nada. Silencioso (/S): solo la app, sin ventana y sin borrar datos.
;
; Cierre del servicio de fondo: corre con el mismo .exe que la app, con un supervisor que lo vuelve a levantar si se cae. Por eso
; primero se le pide frenar de verdad (se deja service.stop en la carpeta de datos y se espera a que service.lock desaparezca,
; hasta 10 segundos) y recién después se cierra lo que quede. El cierre forzado es solo de "LP Cine Vault 2.0.exe": nunca toca a la
; app anterior ("LP Media Center"). Si no hay servicio andando (no hay service.lock), no espera nada.

!include "WordFunc.nsh"
!insertmacro VersionCompare

; Con customCheckAppRunning, electron-builder no incluye esto solo: lo necesita el chequeo de la app abierta.
!include "getProcessInfo.nsh"
Var pid

!macro lpStopService id
  IfFileExists "$PROFILE\.lp-cine-vault-2\service.lock" 0 lpNoService_${id}
  FileOpen $0 "$PROFILE\.lp-cine-vault-2\service.stop" w
  FileClose $0
  StrCpy $1 0
  lpWait_${id}:
    IfFileExists "$PROFILE\.lp-cine-vault-2\service.lock" 0 lpNoService_${id}
    IntOp $1 $1 + 1
    IntCmp $1 50 lpNoService_${id} 0 lpNoService_${id}
    Sleep 200
    Goto lpWait_${id}
  lpNoService_${id}:
  nsExec::Exec 'taskkill /F /IM "LP Cine Vault 2.0.exe"'
  Sleep 1000
!macroend

; Revisa si la app está abierta (y la cierra) como siempre, salvo en el desinstalador interactivo: ahí todavía no se cierra
; nada, porque la persona puede cancelar. Lo cierra lpStopService, después de la ventana. En silencioso (y al actualizar)
; queda todo como estaba.
!macro customCheckAppRunning
  !ifdef BUILD_UNINSTALLER
    ${If} ${Silent}
      !insertmacro IS_POWERSHELL_AVAILABLE
      !insertmacro _CHECK_APP_RUNNING
    ${EndIf}
  !else
    !insertmacro IS_POWERSHELL_AVAILABLE
    !insertmacro _CHECK_APP_RUNNING
  !endif
!macroend

; La ventana que pregunta qué desinstalar. Solo si NO es silencioso (/S) y NO es una actualización (--updated). Código de salida
; 0 sigue; cualquier otro, o cancelar, aborta sin haber frenado ni borrado nada. Si la ventana ni siquiera se puede abrir
; (instalación dañada), no se traba la desinstalación.
!macro lpAskUninstall
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/S" $R1
  IfErrors 0 lpAskDone
  ${If} ${isUpdated}
    Goto lpAskDone
  ${EndIf}
  IfFileExists "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0 lpAskDone
  ClearErrors
  ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --uninstall' $R2
  IfErrors lpAskDone
  StrCmp $R2 0 lpAskDone
  SetErrorLevel 1
  Quit
  lpAskDone:
!macroend

; Antes de instalar: no degradar en silencio. Si ya hay una versión más nueva instalada, avisa y pregunta (por defecto, No);
; con /S sale sin instalar nada. Va antes de frenar el servicio, así salir no deja nada frenado.
!macro customInit
  ReadRegStr $R8 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"
  StrCmp $R8 "" lpNoPrevious
  ${VersionCompare} "$R8" "${VERSION}" $R9
  StrCmp $R9 1 0 lpNoPrevious
  IfSilent lpDowngradeQuit lpDowngradeAsk
  lpDowngradeAsk:
    MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "Ya tenés instalada una versión más nueva de LP Cine Vault 2.0 (la $R8).$\r$\n$\r$\nEste instalador es de la ${VERSION}: si seguís, vas a volver a una versión anterior.$\r$\n$\r$\n¿Querés instalarla igual?" IDYES lpNoPrevious
  lpDowngradeQuit:
    SetErrorLevel 1
    Quit
  lpNoPrevious:
  !insertmacro lpStopService init
!macroend

; Al desinstalar: primero la ventana (que puede cancelar) y recién después se frena el servicio y se cierra la app.
!macro customUnInit
  !insertmacro lpAskUninstall
  !insertmacro lpStopService uninit
!macroend

; Quita el inicio con Windows (Electron lo anota como "electron.app.<nombre>"). Al actualizar no: la app nueva lo vuelve a registrar, pero no hay por qué sacarlo. Los accesos
; directos del escritorio y del menú los quita el desinstalador de electron-builder.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.${PRODUCT_NAME}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCT_NAME}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "electron.app.${PRODUCT_NAME}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${PRODUCT_NAME}"
  ${endIf}
!macroend
