@echo off
echo Pushing SkyLink Flight Tracker to GitHub...
cd /d "%~dp0"
git push -u origin master
if %ERRORLEVEL% == 0 (
    echo.
    echo Success! Your code is now on GitHub:
    echo https://github.com/jasonmatthewrowe/skylink-flight-tracker
) else (
    echo.
    echo Push failed. You may need to authenticate with GitHub.
    echo Try running: git push -u origin master
)
pause
